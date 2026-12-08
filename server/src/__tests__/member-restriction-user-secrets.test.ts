import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog, authUsers, companies, companyMemberships, companySecrets, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  userSecretDefinitions,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { secretRoutes } from "../routes/secrets.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { restrictedDoorCases } from "./helpers/restricted-door-cases.js";

/**
 * PAR-17412 (PAR-17397 stage 8, plan 4.5 last bullet, 5.6, F15): a restricted
 * member's own session creates, reads, rotates, disables and deletes his own
 * value for a personal-secret name an admin defined, and nobody else's. Real
 * auth middleware, real route-table guard, real resolver, real secret service.
 * The definition admin routes and the company secrets list stay closed (Q5: no
 * new names).
 *
 * Rows: `GET`/`POST /api/companies/:companyId/me/user-secrets`, and `PATCH`,
 * `POST .../rotate`, `DELETE` on `.../me/user-secrets/:secretId`.
 */

const THIS_FILE = "server/src/__tests__/member-restriction-user-secrets.test.ts";
const CLOSED = "403 MEMBER_RESTRICTED";
const NOT_FOUND = "404 User secret value not found";
const ROWS = [
  "GET /api/companies/:companyId/me/user-secrets",
  "POST /api/companies/:companyId/me/user-secrets",
  "PATCH /api/companies/:companyId/me/user-secrets/:secretId",
  "POST /api/companies/:companyId/me/user-secrets/:secretId/rotate",
  "DELETE /api/companies/:companyId/me/user-secrets/:secretId",
] as const;

const routers = (db: Parameters<typeof secretRoutes>[0]) => [secretRoutes(db)];

it("rows: all five personal-secret rows are open with this file as their test", () => {
  for (const row of ROWS) {
    const entry = MEMBER_RESTRICTION_ROUTE_TABLE.find((item) => `${item.method} ${item.path}` === row);
    expect(entry, row).toMatchObject({ class: "open", test: THIS_FILE });
  }
});

const COMPANY_DENIED = "403 User does not have access to this company";
/** A company-scoped row: no project in the path, so "cannot read" is his own company. */
const doorToday = (answer: string) => ({
  "bound session": CLOSED, "run JWT for him": CLOSED, "agent key for him": CLOSED,
  "project he cannot read": CLOSED, "project in another company": COMPANY_DENIED, "unknown project": COMPANY_DENIED,
  "unrestricted member": answer, "instance admin": answer, "local board": answer,
  "restricted at off": answer, "restricted at report": answer, "switch off": CLOSED, "restriction read throws": CLOSED,
});

// `today` recorded with `DOOR_CASES_RECORD=1` on 716369e67d (route code unchanged), before this change.
const UNDEFINED_NAME = '404 User secret definition not found for definition key "UNDEFINED_NAME"';
const doorRows: Array<{ row: (typeof ROWS)[number]; body?: unknown; today: string; opened: string }> = [
  { row: ROWS[0], today: "200 object", opened: "200 object" },
  { row: ROWS[1], body: { definitionKey: "UNDEFINED_NAME", value: "x" }, today: UNDEFINED_NAME, opened: UNDEFINED_NAME },
  { row: ROWS[2], body: { status: "disabled" }, today: NOT_FOUND, opened: NOT_FOUND },
  { row: ROWS[3], body: { value: "next" }, today: NOT_FOUND, opened: NOT_FOUND },
  { row: ROWS[4], today: NOT_FOUND, opened: NOT_FOUND },
];
for (const { row, body, today, opened } of doorRows) {
  await restrictedDoorCases({ row, body, routers, today: doorToday(today), opened });
}

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("restricted member's own personal-secret values (PAR-17412)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let sessionUser: string | null = null;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const secretsTmpDir = path.join(os.tmpdir(), `paperclip-restricted-user-secrets-${randomUUID()}`);
  const tag = randomUUID().slice(0, 8);
  const R = `restricted-${tag}`, R2 = `restricted-two-${tag}`, O = `owner-${tag}`;
  let Y = "";
  const base = () => `/api/companies/${Y}/me/user-secrets`;

  const as = async <T>(userId: string, call: (agent: ReturnType<typeof request>) => T): Promise<T> => {
    sessionUser = userId;
    try { return await call(request(app)); } finally { sessionUser = null; }
  };
  const create = (userId: string, body: Record<string, unknown>) => as(userId, (agent) => agent.post(base()).send(body));
  const stored = (ownerUserId: string) => db.select().from(companySecrets)
    .where(and(eq(companySecrets.companyId, Y), eq(companySecrets.scope, "user"), eq(companySecrets.ownerUserId, ownerUserId)));
  const setMode = (mode: "off" | "report" | "enforce") => db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, Y));

  beforeAll(async () => {
    mkdirSync(secretsTmpDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsTmpDir, "master.key");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-user-secrets-");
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
    api.use(secretRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);

    const [y] = await db.insert(companies).values({ name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    Y = y!.id;
    const now = new Date();
    await db.insert(authUsers).values([R, R2, O].map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
      ...[R, R2].map((principalId) => ({ companyId: Y, principalType: "user", principalId, status: "active", membershipRole: "operator", restricted: true })),
    ]);
    await db.insert(userSecretDefinitions).values([
      { companyId: Y, key: "MY_PAT", name: "My PAT", status: "active" },
      { companyId: Y, key: "EXT_PAT", name: "External PAT", status: "active", managedMode: "external_reference" },
    ]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(() => setMode("enforce"));
  afterEach(async () => {
    sessionUser = null;
    await db.delete(companySecrets).where(eq(companySecrets.companyId, Y));
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(secretsTmpDir, { recursive: true, force: true });
  });

  it("he creates, lists, rotates and deletes his own value for an admin-defined name", async () => {
    const created = await create(R, { definitionKey: "MY_PAT", value: "first-secret" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.ownerUserId).toBe(R);
    expect(JSON.stringify(created.body)).not.toContain("first-secret");

    const listed = await as(R, (agent) => agent.get(base()));
    expect(listed.status).toBe(200);
    expect(listed.body.find((item: { definition: { key: string } }) => item.definition.key === "MY_PAT").secret.id).toBe(created.body.id);

    const rotated = await as(R, (agent) => agent.post(`${base()}/${created.body.id}/rotate`).send({ value: "second-secret" }));
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.body.latestVersion).toBe(2);

    const patched = await as(R, (agent) => agent.patch(`${base()}/${created.body.id}`).send({ status: "disabled" }));
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.status).toBe("disabled");

    const removed = await as(R, (agent) => agent.delete(`${base()}/${created.body.id}`));
    expect(removed.status).toBe(200);
    expect((await stored(R)).filter((row) => row.status !== "deleted")).toHaveLength(0);
  });

  it("a value for an undefined name is refused and writes nothing", async () => {
    const res = await create(R, { definitionKey: "INVENTED_NAME", value: "x" });
    expect(res.status).toBe(404);
    expect(await stored(R)).toHaveLength(0);
  });

  it("another person's secretId is 404, byte-equal to an unknown id, for every id route", async () => {
    const his = await create(R2, { definitionKey: "MY_PAT", value: "colleague-secret" });
    expect(his.status).toBe(201);
    const calls: Array<[string, (id: string) => request.Test]> = [
      ["patch", (id) => request(app).patch(`${base()}/${id}`).send({ status: "disabled" })],
      ["rotate", (id) => request(app).post(`${base()}/${id}/rotate`).send({ value: "stolen" })],
      ["delete", (id) => request(app).delete(`${base()}/${id}`)],
    ];
    for (const [name, call] of calls) {
      sessionUser = R;
      const foreign = await call(his.body.id);
      const unknown = await call(randomUUID());
      sessionUser = null;
      expect(foreign.status, name).toBe(404);
      expect({ status: foreign.status, text: foreign.text }, name).toEqual({ status: unknown.status, text: unknown.text });
    }
    const [row] = await stored(R2);
    expect(row).toMatchObject({ status: "active", latestVersion: 1 });
  });

  it("the company secrets list and the definition routes still answer 403 for him", async () => {
    for (const [verb, url] of [
      ["get", `/api/companies/${Y}/secrets`],
      ["get", `/api/companies/${Y}/user-secret-definitions`],
      ["post", `/api/companies/${Y}/user-secret-definitions`],
    ] as const) {
      const res = await as(R, (agent) => agent[verb](url).send({ key: "NEW_NAME", name: "New" }));
      expect(res.status, `${verb} ${url}`).toBe(403);
    }
  });

  it("he cannot choose a storage reference or provider config on any write verb; nothing is written", async () => {
    const mine = await create(R, { definitionKey: "MY_PAT", value: "first-secret" });
    expect(mine.status).toBe(201);
    const otherId = randomUUID();
    const refused = [
      await create(R, { definitionKey: "EXT_PAT", externalRef: "company/secret/path" }),
      await create(R, { definitionKey: "MY_PAT", value: "x", providerConfigId: otherId }),
      await create(R, { definitionKey: "MY_PAT", value: "x", providerVersionRef: "v9" }),
      await as(R, (agent) => agent.patch(`${base()}/${mine.body.id}`).send({ externalRef: "company/secret/path" })),
      await as(R, (agent) => agent.patch(`${base()}/${mine.body.id}`).send({ value: "y", providerConfigId: otherId })),
      await as(R, (agent) => agent.post(`${base()}/${mine.body.id}/rotate`).send({ externalRef: "company/secret/path" })),
      await as(R, (agent) => agent.post(`${base()}/${mine.body.id}/rotate`).send({ value: "y", providerVersionRef: "v9" })),
    ];
    for (const res of refused) expect(res.status, JSON.stringify(res.body)).toBe(422);
    const rows = await stored(R);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: mine.body.id, latestVersion: 1, externalRef: null, status: "active" });
  });

  it("a definition stored outside Paperclip refuses his value; an unrestricted owner is unchanged", async () => {
    const own = await create(R, { definitionKey: "EXT_PAT", value: "typed-secret" });
    expect(own.status).toBe(422);
    expect(JSON.stringify(own.body)).toContain("outside Paperclip");
    expect(await stored(R)).toHaveLength(0);
    // Snapshot of today's answer for the same body from the unrestricted owner (no restriction: the guard is not involved).
    sessionUser = O;
    const owner = await request(app).post(base()).send({ definitionKey: "EXT_PAT", value: "typed-secret" });
    sessionUser = null;
    expect(`${owner.status}`).not.toBe("403");
    expect(owner.text).not.toContain("outside Paperclip");
  });

  it("report records the would-refuse and still answers as today", async () => {
    // The 403 test above leaves its own refusals in the log; count only this call's.
    await db.delete(activityLog).where(and(eq(activityLog.companyId, Y), eq(activityLog.action, "member_restriction.denied")));
    await setMode("report");
    const res = await create(R, { definitionKey: "MY_PAT", value: "report-secret" });
    expect(res.status).toBe(201);
    const rows = await db.select({ id: activityLog.id }).from(activityLog)
      .where(and(eq(activityLog.companyId, Y), eq(activityLog.responsibleUserId, R), eq(activityLog.action, "member_restriction.denied")));
    expect(rows).toHaveLength(1); // one `R-own-project-config` row for the POST: the door and the handler do not both record
  });
});
