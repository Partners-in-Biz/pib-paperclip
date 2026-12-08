import { randomUUID } from "node:crypto";
import express, { Router } from "express";
import request from "supertest";
import { and, eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog, authUsers, companies, companyMemberships, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  projectAccessMembers, projectMemberEnv, projects, userSecretDeclarations, userSecretDefinitions,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { apiRouteNotFound } from "../routes/api-not-found.js";
import { projectRoutes } from "../routes/projects.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { restrictedDoorCases } from "./helpers/restricted-door-cases.js";

/**
 * PAR-17410 (PAR-17397 stage 6, plan 4.5, 5.5, 5.6, F13, F14, F27, F28): a
 * restricted member's own session reads and writes his private env ("My env")
 * on a project he can edit, and nobody else's. Real auth middleware, real
 * route-table guard, real resolver, and the app's real `/api` not-found answer
 * last, as `app.ts` mounts it.
 *
 * Rows: `GET` and `PUT /api/projects/:id/member-env`.
 */

const THIS_FILE = "server/src/__tests__/member-restriction-member-env.test.ts";
const CLOSED = "403 MEMBER_RESTRICTED";
const ABSENT = "404 API route not found";
const OPENED = "200 {bindings}";

/** What the app mounts under `/api`: the routers, then the not-found answer. */
const routers = (db: Parameters<typeof projectRoutes>[0]) => [projectRoutes(db), Router().use(apiRouteNotFound)];

it("rows: both member-env rows are open with this file as their test", () => {
  for (const row of ["GET /api/projects/:id/member-env", "PUT /api/projects/:id/member-env"]) {
    const entry = MEMBER_RESTRICTION_ROUTE_TABLE.find((item) => `${item.method} ${item.path}` === row);
    expect(entry, row).toMatchObject({ class: "open", test: THIS_FILE });
  }
});

// `today` recorded with `DOOR_CASES_RECORD=1` on 0da119608b (the routes did not exist), before this change.
const today = {
  "bound session": CLOSED, "run JWT for him": CLOSED, "agent key for him": CLOSED,
  "project he cannot read": CLOSED, "project in another company": CLOSED, "unknown project": CLOSED,
  "unrestricted member": ABSENT, "instance admin": ABSENT, "local board": ABSENT,
  "restricted at off": ABSENT, "restricted at report": ABSENT, "switch off": CLOSED, "restriction read throws": CLOSED,
};
await restrictedDoorCases({ row: "GET /api/projects/:id/member-env", routers, today, opened: OPENED });
await restrictedDoorCases({
  row: "PUT /api/projects/:id/member-env", body: { bindings: { LOG_LEVEL: "debug" } }, routers, today, opened: OPENED,
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("restricted member's private env (PAR-17410)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let sessionUser: string | null = null;
  const tag = randomUUID().slice(0, 8);
  const R = `restricted-${tag}`, R2 = `restricted-two-${tag}`, O = `owner-${tag}`, U = `member-${tag}`;
  const V = `restricted-viewer-${tag}`;
  // Under an unescaped `LIKE`, `memberEnv.wild_<tag>.%` also matches `memberEnv.wildX<tag>.<KEY>` (F28).
  const A = `wild_${tag}`, B = `wildX${tag}`;
  let Y = "";

  const as = async <T>(userId: string, call: (agent: ReturnType<typeof request>) => T): Promise<T> => {
    sessionUser = userId;
    try { return await call(request(app)); } finally { sessionUser = null; }
  };
  const path = (projectId: string) => `/api/projects/${projectId}/member-env`;
  const read = (userId: string, projectId: string) => as(userId, (agent) => agent.get(path(projectId)));
  const put = (userId: string, projectId: string, bindings: Record<string, unknown>) =>
    as(userId, (agent) => agent.put(path(projectId)).send({ bindings }));
  const setMode = (mode: "off" | "report" | "enforce") => db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, Y));
  /** A project every restricted test person can read and edit (on its access list). */
  const project = async () => {
    const [row] = await db.insert(projects).values({ companyId: Y, name: `Env ${randomUUID().slice(0, 8)}`, privacyOwnerUserId: O }).returning();
    await db.insert(projectAccessMembers).values([R, R2, A, B, V].map((subjectId) => ({ companyId: Y, projectId: row!.id, subjectType: "user", subjectId })));
    return row!.id;
  };
  const storedRows = (projectId: string) => db.select({ userId: projectMemberEnv.userId, env: projectMemberEnv.env })
    .from(projectMemberEnv).where(eq(projectMemberEnv.projectId, projectId));
  const declarations = (projectId: string, userId: string) => db.select({ configPath: userSecretDeclarations.configPath })
    .from(userSecretDeclarations).where(and(eq(userSecretDeclarations.targetId, projectId),
      like(userSecretDeclarations.configPath, `memberEnv.${userId}.%`)));

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-member-env-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async () => sessionUser
        ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
        : null,
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    for (const router of routers(db)) api.use(router);
    app.use("/api", api);
    app.use(errorHandler);

    const [y] = await db.insert(companies).values({ name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    Y = y!.id;
    const now = new Date();
    await db.insert(authUsers).values([R, R2, O, U, A, B, V].map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
      { companyId: Y, principalType: "user", principalId: U, status: "active", membershipRole: "operator" },
      ...[R, R2, A, B].map((principalId) => ({
        companyId: Y, principalType: "user", principalId, status: "active", membershipRole: "operator", restricted: true,
      })),
      { companyId: Y, principalType: "user", principalId: V, status: "active", membershipRole: "viewer", restricted: true },
    ]);
    await db.insert(userSecretDefinitions).values([
      { companyId: Y, key: "MY_PAT", name: "My PAT", status: "active" },
      { companyId: Y, key: "OLD_PAT", name: "Old PAT", status: "archived" },
    ]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(() => setMode("enforce"));
  afterEach(() => { sessionUser = null; });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("plain and a legacy string are stored; the legacy string as plain; he reads them back", async () => {
    const id = await project();
    const res = await put(R, id, { LOG_LEVEL: "debug", Mixed_Case: { type: "plain", value: "yes" } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const expected = { LOG_LEVEL: { type: "plain", value: "debug" }, Mixed_Case: { type: "plain", value: "yes" } };
    expect(res.body).toEqual({ bindings: expected });
    expect(await storedRows(id)).toEqual([{ userId: R, env: expected }]);
    expect((await read(R, id)).body).toEqual({ bindings: expected });
  });

  it("nothing set: he reads an empty env", async () => {
    const id = await project();
    const res = await read(R, id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bindings: {} });
  });

  it("a second write replaces his env in his one row", async () => {
    const id = await project();
    expect((await put(R, id, { ONE: "1", TWO: "2" })).status).toBe(200);
    expect((await put(R, id, { TWO: "two" })).status).toBe(200);
    expect(await storedRows(id)).toEqual([{ userId: R, env: { TWO: { type: "plain", value: "two" } } }]);
  });

  // Each refusal of plan 4.5 by name, as typed and in lower and mixed case: 422 naming the key, nothing stored.
  const REFUSED_NAMES: Record<string, string> = {
    "server secret": "PAPERCLIP_AGENT_JWT_SECRET",
    "server secret prefix": "PAPERCLIP_SECRETS_ANYTHING",
    "run-time strip list": "BASH_ENV",
    "run-time strip list (API key)": "PAPERCLIP_API_KEY",
    "managed GitHub token": "GH_TOKEN",
    "managed GitHub token (git)": "PAPERCLIP_GIT_TOKEN",
    "adapter provider credential": "ANTHROPIC_API_KEY",
    "adapter provider base URL": "OPENAI_BASE_URL",
    "adapter provider key": "OPENROUTER_API_KEY",
  };
  const mixed = (name: string) => name.split("").map((char, index) => (index % 2 ? char.toLowerCase() : char)).join("");
  for (const [rule, name] of Object.entries(REFUSED_NAMES)) {
    it(`refuses a ${rule} name (${name}) in upper, lower and mixed case`, async () => {
      const id = await project();
      for (const key of [name, name.toLowerCase(), mixed(name)]) {
        const res = await put(R, id, { SAFE: "ok", [key]: "value" });
        expect(res.status, `${key}: ${JSON.stringify(res.body)}`).toBe(422);
        expect(res.body.error, key).toContain(key);
        expect(res.body.details).toMatchObject({ code: "member_env_key_refused", key });
      }
      expect(await storedRows(id)).toEqual([]);
    });
  }

  it("refuses a name failing the pattern, as typed and in mixed case", async () => {
    const id = await project();
    for (const key of ["bad-name", "Bad-Name", "1START", " PADDED"]) {
      const res = await put(R, id, { [key]: "value" });
      expect(res.status, key).toBe(422);
      expect(res.body.error, key).toContain(key);
    }
    expect(await storedRows(id)).toEqual([]);
  });

  it("refuses any company secret reference", async () => {
    const id = await project();
    for (const key of ["DB_URL", "db_url", "Db_Url"]) {
      const res = await put(R, id, { [key]: { type: "secret_ref", secretId: randomUUID() } });
      expect(res.status, key).toBe(422);
      expect(res.body.error, key).toContain(key);
    }
    expect(await storedRows(id)).toEqual([]);
  });

  it("a personal secret reference only for an active definition; its declaration sits under his prefix", async () => {
    const id = await project();
    for (const missing of ["OLD_PAT", "NO_SUCH_PAT"]) {
      const res = await put(R, id, { Pat_Env: { type: "user_secret_ref", key: missing } });
      expect(res.status, missing).toBe(422);
      expect(res.body.error, missing).toContain("Pat_Env");
    }
    expect(await storedRows(id)).toEqual([]);
    const ok = await put(R, id, { PAT: { type: "user_secret_ref", key: "MY_PAT" } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.bindings.PAT).toMatchObject({ type: "user_secret_ref", key: "MY_PAT" });
    expect(await declarations(id, R)).toEqual([{ configPath: `memberEnv.${R}.PAT` }]);
    // Clearing his env removes his declaration.
    expect((await put(R, id, {})).status).toBe(200);
    expect(await declarations(id, R)).toEqual([]);
  });

  it("a project he can read but not edit: 403 for read and write, nothing stored", async () => {
    const id = await project();
    const seen = await read(V, id);
    expect(seen.status, JSON.stringify(seen.body)).toBe(403);
    expect((await put(V, id, { LOG_LEVEL: "debug" })).status).toBe(403);
    expect(await storedRows(id)).toEqual([]);
  });

  it("he reads only his own row; another member's row is never returned or changed", async () => {
    const id = await project();
    expect((await put(R2, id, { OTHER: "secret-of-r2" })).status).toBe(200);
    await db.insert(projectMemberEnv).values({ companyId: Y, projectId: id, userId: O, env: { OWNER: { type: "plain", value: "secret-of-o" } } });
    const first = await read(R, id);
    expect(first.body).toEqual({ bindings: {} });
    expect(first.text).not.toContain("secret-of");
    expect((await put(R, id, { MINE: "mine" })).status).toBe(200);
    const mine = await read(R, id);
    expect(mine.body).toEqual({ bindings: { MINE: { type: "plain", value: "mine" } } });
    expect(mine.text).not.toContain("secret-of");
    const rows = await storedRows(id);
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.userId === R2)?.env).toEqual({ OTHER: { type: "plain", value: "secret-of-r2" } });
    expect(rows.find((row) => row.userId === O)?.env).toEqual({ OWNER: { type: "plain", value: "secret-of-o" } });
  });

  it("declarations of member A are not deleted by member B's write (escaped LIKE)", async () => {
    const id = await project();
    expect((await put(B, id, { PAT: { type: "user_secret_ref", key: "MY_PAT" } })).status).toBe(200);
    expect(await declarations(id, B)).toHaveLength(1);
    // A's prefix `memberEnv.wild_<tag>` matches B's paths when `_` is a wildcard.
    expect((await put(A, id, { PAT: { type: "user_secret_ref", key: "MY_PAT" } })).status).toBe(200);
    expect((await put(A, id, {})).status).toBe(200);
    expect(await declarations(id, B)).toEqual([{ configPath: `memberEnv.${B}.PAT` }]);
  });

  it("project env in a create or a patch body is still refused for him", async () => {
    const id = await project();
    const env = { LOG_LEVEL: { type: "plain", value: "debug" } };
    const created = await as(R, (agent) => agent.post(`/api/companies/${Y}/projects`).send({ name: "Mine", env }));
    expect(created.status, JSON.stringify(created.body)).toBe(403);
    expect(created.body.details?.code ?? created.body.code).toBe("MEMBER_RESTRICTED");
    const patched = await as(R, (agent) => agent.patch(`/api/projects/${id}`).send({ env }));
    expect(patched.status, JSON.stringify(patched.body)).toBe(403);
    const [row] = await db.select({ env: projects.env }).from(projects).where(eq(projects.id, id));
    expect(row!.env).toBeNull();
  });

  it("a write is logged with the key names and never the values", async () => {
    const id = await project();
    expect((await put(R, id, { LOG_LEVEL: "value-not-logged" })).status).toBe(200);
    const [entry] = await db.select({ details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.entityId, id), eq(activityLog.action, "project.member_env_updated")));
    expect(entry?.details).toEqual({ envKeys: ["LOG_LEVEL"] });
    expect(JSON.stringify(entry)).not.toContain("value-not-logged");
  });

  it("unrestricted member: the route does not exist for him (today's answer)", async () => {
    const id = await project();
    await db.insert(projectAccessMembers).values({ companyId: Y, projectId: id, subjectType: "user", subjectId: U });
    for (const res of [await read(U, id), await put(U, id, { LOG_LEVEL: "debug" })]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "API route not found" });
    }
    expect(await storedRows(id)).toEqual([]);
  });
});
