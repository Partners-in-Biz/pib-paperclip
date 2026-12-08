import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentApiKeys, agents, authUsers, boardApiKeys, companies, companyMemberships, createDb, instanceUserRoles,
  projectAccessMembers, projects,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { projectRoutes } from "../routes/projects.js";
import { loadActorMemberships } from "../services/member-restriction/actor-memberships.js";
import { MEMBER_RESTRICTION_DENIED_ACTION } from "../services/member-restriction/admin.js";
import {
  MEMBER_OWN_PROJECT_CONFIG_ENV, OWN_PROJECT_CONFIG_RULE_ID, ownProjectConfigBinding,
} from "../services/member-restriction/own-project-config.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17405 (PAR-17397 stage 1, plan 5.0): the one seam later stages open
 * their doors through. `ownProjectConfigBinding` per caller class, through the
 * real auth middleware and the real resolver; and `memberConfig.open` on the
 * project read. No route opens and no route-table row changes here.
 */

const support = await getEmbeddedPostgresTestSupport();

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("own project config database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

it("the release switch is read only through own-project-config.ts", () => {
  // Stage 1 rule: every later stage asks the module, never the environment.
  const root = new URL("../", import.meta.url);
  const readers = (readdirSync(root, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".ts") && !file.includes("__tests__") && !file.endsWith(".test.ts"))
    .filter((file) => readFileSync(new URL(file, root), "utf8").includes(MEMBER_OWN_PROJECT_CONFIG_ENV));
  expect(readers).toEqual(["services/member-restriction/own-project-config.ts"]);
});

type Actor = Express.Request["actor"];
type Answer = string;
/** `null`, `{personId,mode}` with ids named, or `<status> <code>`. */
const answerOf = (res: request.Response, names: Record<string, string>): Answer => {
  if (res.status !== 200) return `${res.status} ${res.body?.code ?? res.body?.error ?? ""}`.trim();
  const binding = res.body.binding as { personId: string; mode: string } | null;
  return binding ? `${names[binding.personId] ?? binding.personId} ${binding.mode}` : "null";
};

(support.supported ? describe : describe.skip)("ownProjectConfigBinding and memberConfig.open (PAR-17397 5.0)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let sessionUser: string | null = null;
  let injected: Actor;
  const R = `restricted-${randomUUID()}`, O = `owner-${randomUUID()}`, U = `member-${randomUUID()}`, ADMIN = `admin-${randomUUID()}`;
  /** An instance admin whose membership is flagged: the route guard passes him untouched, so does the seam. */
  const FLAGGED_ADMIN = `flagged-admin-${randomUUID()}`;
  const NAMES = { [R]: "R" } as Record<string, string>;
  let Y = "", agentY = "", agentKey = "", boardKey = "";

  /** The probe route and the project routes behind the real auth middleware (or an injected actor). */
  const mount = (auth: "authenticated" | "local_trusted" | "injected") => {
    const app = express();
    app.use(express.json());
    app.use(auth === "injected" ? (req, _res, next) => { req.actor = injected; next(); } : actorMiddleware(db, {
      deploymentMode: auth,
      resolveSession: async () => sessionUser
        ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
        : null,
    }));
    app.get("/probe/:companyId", async (req, res, next) => {
      try { res.json({ binding: await ownProjectConfigBinding(db, req, req.params.companyId as string) }); } catch (error) { next(error); }
    });
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(projectRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);
    return app;
  };
  let apps: Record<"authenticated" | "local_trusted" | "injected", express.Express>;

  const setMode = (mode: "off" | "report" | "enforce") => db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, Y));
  const withMode = async <T,>(mode: "off" | "report" | "enforce", run: () => Promise<T>) => {
    await setMode(mode);
    try { return await run(); } finally { await setMode("enforce"); }
  };
  const session = async (userId: string, path: string) => {
    sessionUser = userId;
    try { return await request(apps.authenticated).get(path); } finally { sessionUser = null; }
  };
  const bearer = (token: string, path: string) => request(apps.authenticated).get(path).set("authorization", `Bearer ${token}`);
  const runToken = () => createLocalAgentJwt(agentY, Y, "process", randomUUID(), R)!;
  const probe = () => `/probe/${Y}`;
  const restrictedMcp = async (purpose: "personal" | "agent"): Promise<Actor> => {
    // The two actors `services/public-mcp/oauth.ts` builds (`authorizeGrant`): personal and agent purpose.
    const memberships = await loadActorMemberships(db, { userId: R, companyId: Y, activeOnly: true });
    return purpose === "personal"
      ? { type: "board", source: "mcp_oauth", userId: R, companyIds: [Y], memberships, isInstanceAdmin: false } as Actor
      : { type: "agent", source: "mcp_oauth", agentId: agentY, companyId: Y, onBehalfOfUserId: R, onBehalfOfMemberships: memberships } as Actor;
  };
  const viaInjected = async (actor: Actor, path: string) => { injected = actor; return request(apps.injected).get(path); };
  const denialCount = async () => (await db.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.companyId, Y),
    eq(activityLog.responsibleUserId, R), eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION)))).length;
  const clearDenials = () => db.delete(activityLog).where(and(eq(activityLog.companyId, Y), eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION)));

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-own-project-config-");
    db = createDb(tempDb.connectionString);
    apps = { authenticated: mount("authenticated"), local_trusted: mount("local_trusted"), injected: mount("injected") };
    const [y] = await db.insert(companies).values({ name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`,
      memberRestrictionMode: "enforce" }).returning();
    Y = y!.id;
    const now = new Date();
    await db.insert(authUsers).values([R, O, U, ADMIN, FLAGGED_ADMIN].map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true,
      createdAt: now, updatedAt: now })));
    await db.insert(instanceUserRoles).values([ADMIN, FLAGGED_ADMIN].map((userId) => ({ userId, role: "instance_admin" })));
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
      { companyId: Y, principalType: "user", principalId: R, status: "active", membershipRole: "operator", restricted: true },
      { companyId: Y, principalType: "user", principalId: U, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: ADMIN, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: FLAGGED_ADMIN, status: "active", membershipRole: "operator", restricted: true },
    ]);
    const [agent] = await db.insert(agents).values({ companyId: Y, name: "Agent of R", adapterType: "process", status: "idle" }).returning();
    agentY = agent!.id;
    agentKey = `pcp_${randomUUID()}`;
    boardKey = `pcp_${randomUUID()}`;
    const sha = (token: string) => createHash("sha256").update(token).digest("hex");
    await db.insert(agentApiKeys).values({ companyId: Y, agentId: agentY, responsibleUserId: R, name: "key", keyHash: sha(agentKey) });
    await db.insert(boardApiKeys).values({ userId: R, name: "board key", keyHash: sha(boardKey) });
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("unit table: one row per caller class", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "own-project-config");
    const rows: Array<[string, () => Promise<request.Response>, Answer]> = [
      ["restricted session at enforce", () => session(R, probe()), "R enforce"],
      ["restricted session at report", () => withMode("report", () => session(R, probe())), "R report"],
      ["restricted session at off", () => withMode("off", () => session(R, probe())), "null"],
      ["run JWT with onBehalfOfUserId = him", () => bearer(runToken(), probe()), "403 MEMBER_RESTRICTED"],
      ["agent key with onBehalfOfUserId = him", () => bearer(agentKey, probe()), "403 MEMBER_RESTRICTED"],
      ["his board key (not a session)", () => bearer(boardKey, probe()), "403 MEMBER_RESTRICTED"],
      ["assistant connection, personal", async () => viaInjected(await restrictedMcp("personal"), probe()), "403 MEMBER_RESTRICTED"],
      ["assistant connection, agent purpose", async () => viaInjected(await restrictedMcp("agent"), probe()), "403 MEMBER_RESTRICTED"],
      ["a run he authorized", () => viaInjected({ type: "agent", source: "agent_jwt", agentId: agentY, companyId: Y, runId: randomUUID(),
        onBehalfOfUserId: null, authorizingUserId: R } as Actor, probe()), "403 MEMBER_RESTRICTED"],
      ["run JWT at report", () => withMode("report", () => bearer(runToken(), probe())), "null"],
      ["unrestricted member", () => session(U, probe()), "null"],
      ["instance admin", () => session(ADMIN, probe()), "null"],
      ["instance admin with a restricted flag", () => session(FLAGGED_ADMIN, probe()), "null"],
      ["local board", () => request(apps.local_trusted).get(probe()), "null"],
    ];
    const answers = Object.fromEntries(await rows.reduce(async (done, [name, send]) =>
      [...await done, [name, answerOf(await send(), NAMES)] as const], Promise.resolve([] as (readonly [string, string])[])));
    expect(answers).toEqual(Object.fromEntries(rows.map(([name, , expected]) => [name, expected])));
  });

  it("switch off: the doors are closed (enforce 403, report records and answers null); kill switch: null", async () => {
    vi.stubEnv(MEMBER_OWN_PROJECT_CONFIG_ENV, "off");
    expect(answerOf(await session(R, probe()), NAMES)).toBe("403 MEMBER_RESTRICTED");
    await clearDenials();
    expect(answerOf(await withMode("report", () => session(R, probe())), NAMES)).toBe("null");
    expect(await denialCount()).toBe(1);
    const [record] = await db.select({ details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.companyId, Y), eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION)));
    expect(record!.details).toMatchObject({ ruleId: OWN_PROJECT_CONFIG_RULE_ID, mode: "report" });
    vi.stubEnv(MEMBER_OWN_PROJECT_CONFIG_ENV, "on");
    expect(answerOf(await session(R, probe()), NAMES)).toBe("R enforce");
    vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
    expect(answerOf(await session(R, probe()), NAMES)).toBe("null");
  });

  it("a run under enforce is recorded once; the binding writes nothing else", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "own-project-config");
    await clearDenials();
    expect(answerOf(await bearer(runToken(), probe()), NAMES)).toBe("403 MEMBER_RESTRICTED");
    expect(await denialCount()).toBe(1);
  });

  it("restriction read throws: 503", async () => {
    const corrupt = (value: unknown) => db.update(companyMemberships).set({ restrictedAgentIds: value as string[] })
      .where(and(eq(companyMemberships.companyId, Y), eq(companyMemberships.principalId, R)));
    await corrupt({ broken: true });
    try {
      expect(answerOf(await session(R, probe()), NAMES)).toBe("503 MEMBER_RESTRICTION_UNAVAILABLE");
    } finally { await corrupt([]); }
  });

  describe("memberConfig on GET /api/projects/:id", () => {
    const project = async () => {
      const [row] = await db.insert(projects).values({ companyId: Y, name: `P ${randomUUID().slice(0, 8)}`, privacyOwnerUserId: O }).returning();
      await db.insert(projectAccessMembers).values({ companyId: Y, projectId: row!.id, subjectType: "user", subjectId: R });
      return `/api/projects/${row!.id}`;
    };
    const memberConfigOf = (res: request.Response) => {
      expect(res.status, `${res.req.method} ${res.req.path} ${res.text}`).toBe(200);
      return Object.hasOwn(res.body, "memberConfig") ? res.body.memberConfig : "absent";
    };

    it("restricted session at enforce: open with the switch on, closed with it off", async () => {
      expect(memberConfigOf(await session(R, await project()))).toEqual({ open: true });
      vi.stubEnv(MEMBER_OWN_PROJECT_CONFIG_ENV, "off");
      expect(memberConfigOf(await session(R, await project()))).toEqual({ open: false });
    });

    it("absent for every other caller: unrestricted member, instance admin, local board, his run, him at report and off", async () => {
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "own-project-config");
      expect(memberConfigOf(await session(U, await project()))).toBe("absent");
      expect(memberConfigOf(await session(ADMIN, await project()))).toBe("absent");
      expect(memberConfigOf(await request(apps.local_trusted).get(await project()))).toBe("absent");
      expect(memberConfigOf(await bearer(runToken(), await project()))).toBe("absent");
      expect(memberConfigOf(await withMode("report", async () => session(R, await project())))).toBe("absent");
      expect(memberConfigOf(await withMode("off", async () => session(R, await project())))).toBe("absent");
      vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
      expect(memberConfigOf(await session(R, await project()))).toBe("absent");
    });
  });
});
