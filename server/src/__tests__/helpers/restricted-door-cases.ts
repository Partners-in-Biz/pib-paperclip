import { createHash, randomUUID } from "node:crypto";
import express, { type Router } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, instanceUserRoles,
  projectAccessMembers, projects, type Db,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../../agent-auth-jwt.js";
import { actorMiddleware } from "../../middleware/auth.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { MEMBER_RESTRICTION_DENIED_ACTION } from "../../services/member-restriction/admin.js";
import { MEMBER_OWN_PROJECT_CONFIG_ENV } from "../../services/member-restriction/own-project-config.js";
import { memberRestrictionRouteGuard } from "../../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";

/**
 * PAR-17397 plan 5.0: the caller cases every stage that opens a project door
 * pins, through the real auth middleware, the real route-table guard and the
 * real resolver. One call per route: `restrictedDoorCases({ row, ... })`.
 *
 * R is restricted in company Y (`enforce`), U is an unrestricted member of Y,
 * ADMIN an instance admin who is also a member of Y, and the local board is `local_trusted`. Each case
 * runs on a fresh project R can read (he is on its access list), so a write
 * that goes through cannot change the next case.
 */

export const DOOR_CASES = [
  "bound session",
  "run JWT for him",
  "agent key for him",
  "project he cannot read",
  "project in another company",
  "unknown project",
  "unrestricted member",
  "instance admin",
  "local board",
  "restricted at off",
  "restricted at report",
  "switch off",
  "restriction read throws",
] as const;
export type DoorCase = (typeof DOOR_CASES)[number];

const NOT_FOUND_TRIO: readonly DoorCase[] = ["project he cannot read", "project in another company", "unknown project"];

/**
 * A row whose path names a company and no project
 * (`GET /api/companies/:companyId/project-repositories`). Its not-found cases
 * are another company and an unknown company id; "project he cannot read" is
 * then his own company, so it answers as the bound session.
 */
const companyScoped = (path: string) => path.includes(":companyId") && !/:id(?=\/|$)/.test(path);
const notFoundCases = (path: string): readonly DoorCase[] => companyScoped(path)
  ? ["project in another company", "unknown project"] : NOT_FOUND_TRIO;

export interface DoorRoute {
  /**
   * The route-table row, e.g. `PUT /api/projects/:id/repositories`; `:id` takes a project id, `:secretId` an unknown id and
   * `:companyId` his company (another company and an unknown id in the not-found cases).
   */
  row: string;
  body?: unknown;
  /** The routers the row lives in, mounted under `/api` behind the auth middleware and the route guard. */
  routers: (db: Db) => Router[];
  /** Every case's answer (`answerOf`) recorded before the stage's change. */
  today: Record<DoorCase, string>;
  /**
   * Set by the stage that opens the row: what the bound session gets now. Then
   * runs and keys working for him must get 403 `MEMBER_RESTRICTED`, a failed
   * restriction read 503, and the not-found trio stops being pinned to today's.
   * Absent: the row is still closed and every case keeps today's answer.
   */
  opened?: string;
}

/** Status and code for a refusal; status and the sorted top-level keys for a success. */
export function answerOf(res: request.Response): string {
  if (res.status >= 300) return `${res.status} ${res.body?.code ?? res.body?.details?.code ?? res.body?.error ?? ""}`.trim();
  const body = res.body;
  const shape = body && typeof body === "object" && !Array.isArray(body) ? `{${Object.keys(body).sort().join(",")}}` : typeof body;
  return `${res.status} ${shape}`;
}

/** What one case must answer. */
export function expectedDoorAnswer(route: DoorRoute, name: DoorCase): string | null {
  if (!route.opened) return route.today[name];
  const path = route.row.split(" ")[1]!;
  if (name === "bound session" || (name === "project he cannot read" && companyScoped(path))) return route.opened;
  if (name === "run JWT for him" || name === "agent key for him") return "403 MEMBER_RESTRICTED";
  if (name === "restriction read throws") return "503 MEMBER_RESTRICTION_UNAVAILABLE";
  if (notFoundCases(path).includes(name)) return null; // only byte-equal to each other
  return route.today[name];
}

/** Registers one `describe` with a test per case. Call it at the top level of a test file: `await restrictedDoorCases(...)`. */
export async function restrictedDoorCases(route: DoorRoute): Promise<void> {
  const [method, path] = route.row.split(" ") as [string, string];
  const verb = method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
  const support = await getEmbeddedPostgresTestSupport();

  (support.supported ? describe : describe.skip)(`restricted door cases: ${route.row} (PAR-17397 5.0)`, () => {
    let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
    let db: ReturnType<typeof createDb>;
    let authenticated: express.Express;
    let localBoard: express.Express;
    let sessionUser: string | null = null;
    const R = `restricted-${randomUUID()}`, O = `owner-${randomUUID()}`, U = `member-${randomUUID()}`;
    const ADMIN = `instance-admin-${randomUUID()}`, OX = `owner-x-${randomUUID()}`;
    let Y = "", X = "", agentY = "", agentKey = "";

    const mount = (deploymentMode: "authenticated" | "local_trusted") => {
      const app = express();
      app.use(express.json());
      app.use(actorMiddleware(db, {
        deploymentMode,
        resolveSession: async () => sessionUser
          ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
          : null,
      }));
      const api = express.Router();
      api.use(memberRestrictionRouteGuard(db));
      for (const router of route.routers(db)) api.use(router);
      app.use("/api", api);
      app.use(errorHandler);
      return app;
    };
    const readableProject = async () => {
      const [row] = await db.insert(projects).values({ companyId: Y, name: `Door ${randomUUID().slice(0, 8)}`, privacyOwnerUserId: O }).returning();
      await db.insert(projectAccessMembers).values({ companyId: Y, projectId: row!.id, subjectType: "user", subjectId: R });
      return row!.id;
    };
    const send = (app: express.Express, projectId: string, headers: Record<string, string> = {}, companyId = Y) => {
      let call = request(app)[verb](path.replace(":companyId", companyId).replace(/:id(?=\/|$)/, projectId).replace(":secretId", randomUUID()));
      for (const [name, value] of Object.entries(headers)) call = call.set(name, value);
      return route.body === undefined ? call : call.send(route.body as object);
    };
    const asUser = async (userId: string, projectId?: string, companyId?: string) => {
      sessionUser = userId;
      try { return await send(authenticated, projectId ?? await readableProject(), {}, companyId); } finally { sessionUser = null; }
    };
    const setMode = (mode: "off" | "report" | "enforce") => db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, Y));
    const denials = () => db.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.companyId, Y),
      eq(activityLog.responsibleUserId, R), eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION)));

    const cases: Record<DoorCase, () => Promise<request.Response>> = {
      "bound session": () => asUser(R),
      "run JWT for him": async () => {
        const token = createLocalAgentJwt(agentY, Y, "process", randomUUID(), R);
        return send(authenticated, await readableProject(), { authorization: `Bearer ${token}` });
      },
      "agent key for him": async () => send(authenticated, await readableProject(), { authorization: `Bearer ${agentKey}` }),
      "project he cannot read": async () => {
        const [hidden] = await db.insert(projects).values({ companyId: Y, name: "Hidden", privacyOwnerUserId: O }).returning();
        return asUser(R, hidden!.id);
      },
      "project in another company": async () => {
        const [other] = await db.insert(projects).values({ companyId: X, name: "Other company", privacyOwnerUserId: OX }).returning();
        return asUser(R, other!.id, X);
      },
      "unknown project": () => asUser(R, randomUUID(), randomUUID()),
      "unrestricted member": () => asUser(U),
      "instance admin": () => asUser(ADMIN),
      "local board": async () => send(localBoard, await readableProject()),
      "restricted at off": async () => {
        await setMode("off");
        try { return await asUser(R); } finally { await setMode("enforce"); }
      },
      "restricted at report": async () => {
        await setMode("report");
        await db.delete(activityLog).where(and(eq(activityLog.companyId, Y), eq(activityLog.responsibleUserId, R),
          eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION)));
        try {
          const res = await asUser(R);
          expect((await denials()).length, "report records a would-refuse").toBeGreaterThan(0);
          return res;
        } finally { await setMode("enforce"); }
      },
      "switch off": async () => {
        vi.stubEnv(MEMBER_OWN_PROJECT_CONFIG_ENV, "off");
        return asUser(R);
      },
      "restriction read throws": async () => {
        // A stored list that is not a list of strings: the real resolver refuses to read it.
        const corrupt = (value: unknown) => db.update(companyMemberships).set({ restrictedAgentIds: value as string[] })
          .where(and(eq(companyMemberships.companyId, Y), eq(companyMemberships.principalId, R)));
        await corrupt({ broken: true });
        try { return await asUser(R); } finally { await corrupt([]); }
      },
    };

    beforeAll(async () => {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-door-cases-");
      db = createDb(tempDb.connectionString);
      authenticated = mount("authenticated");
      localBoard = mount("local_trusted");
      const [y, x] = await db.insert(companies).values([
        { name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
        { name: "X", issuePrefix: `X${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      ]).returning();
      Y = y!.id; X = x!.id;
      const now = new Date();
      await db.insert(authUsers).values([R, O, U, ADMIN, OX].map((id) => ({ id, name: id, email: `${id}@example.test`,
        emailVerified: true, createdAt: now, updatedAt: now })));
      await db.insert(instanceUserRoles).values({ userId: ADMIN, role: "instance_admin" });
      await db.insert(companyMemberships).values([
        { companyId: Y, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
        { companyId: Y, principalType: "user", principalId: R, status: "active", membershipRole: "operator", restricted: true },
        { companyId: Y, principalType: "user", principalId: U, status: "active", membershipRole: "operator" },
        { companyId: Y, principalType: "user", principalId: ADMIN, status: "active", membershipRole: "operator" },
        { companyId: X, principalType: "user", principalId: OX, status: "active", membershipRole: "owner" },
      ]);
      const [agent] = await db.insert(agents).values({ companyId: Y, name: "Agent of R", adapterType: "process", status: "idle" }).returning();
      agentY = agent!.id;
      agentKey = `pcp_${randomUUID()}`;
      await db.insert(agentApiKeys).values({ companyId: Y, agentId: agentY, responsibleUserId: R, name: "key",
        keyHash: createHash("sha256").update(agentKey).digest("hex") });
    }, 120_000);

    afterAll(async () => {
      await db?.$client.end({ timeout: 5 });
      await tempDb?.cleanup();
    });

    for (const name of DOOR_CASES) {
      it(name, async () => {
        vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "restricted-door-cases");
        try {
          const answer = answerOf(await cases[name]());
          // Recording `today` on the commit before a stage: `DOOR_CASES_RECORD=1` prints each answer.
          if (process.env.DOOR_CASES_RECORD === "1") console.log(`door case ${JSON.stringify(name)}: ${JSON.stringify(answer)}`);
          const expected = expectedDoorAnswer(route, name);
          if (expected !== null) expect(answer, name).toBe(expected);
          else expect(answer, name).not.toMatch(/^2/);
        } finally {
          vi.unstubAllEnvs();
        }
      });
    }

    it("the not-found cases are byte-equal to each other", async () => {
      const answers = [];
      for (const name of notFoundCases(path)) {
        const res = await cases[name]();
        answers.push({ status: res.status, text: res.text });
      }
      expect(answers[1]).toEqual(answers[0]);
      for (const answer of answers.slice(1)) expect(answer).toEqual(answers[0]);
    });
  });
}
