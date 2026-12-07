import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  plugins,
  pluginDatabaseNamespaces,
  projectPartnerShares,
  projects,
  type Db,
} from "@paperclipai/db";
import { PARTNER_SHARED_PROJECTS_SWITCH_ENV } from "@paperclipai/shared";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { partnerShareRoutes } from "../routes/partner-shares.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { PARTNERS_PLUGIN_KEY } from "../services/partner-links.js";
import { acceptProjectPartnerShare, revokeProjectPartnerShare } from "../services/project-partner-shares.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * M4 stage 1 (PAR-16428; plan PAR-16416 5.3, 5.4, section 8 row 1): the share
 * lifecycle on both sides, through the real `actorMiddleware` and route guard
 * on embedded Postgres. Refusals first; every refusal is the one 404 body.
 */

const support = await getEmbeddedPostgresTestSupport();
const NS = `plugin_partners_test_${randomUUID().slice(0, 8)}`;
const JWT_SECRET = "partner-shares-test-secret";
const REFUSAL = { error: "Shared project not found" };

describe("partner shares database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("project partner share lifecycle routes (M4 B1)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let db2: ReturnType<typeof createDb>;
  let app: express.Express;
  let switchMode: "on" | "off" | "throw" = "on";
  let H = "", P = "", Z = "", linkId = "", agentH = "", agentP = "";
  const project = { open: "", priv: "", archived: "", personal: "" };

  const u = (name: string) => `${name}-${randomUUID()}`;
  const HOWNER = u("howner"), HADMIN = u("hadmin"), HOPERATOR = u("hoperator"), HVIEWER = u("hviewer"), HRESTRICTED = u("hrestricted");
  const POWNER = u("powner"), PADMIN = u("padmin"), POPERATOR = u("poperator"), PVIEWER = u("pviewer"), PRESTRICTED = u("prestricted");

  type Headers = Record<string, string>;
  const as = (userId: string): Headers => ({ "x-test-session": userId, origin: "http://localhost" });
  const bearer = (token: string): Headers => ({ authorization: ["Bearer", token].join(" ") });
  async function agentKey(companyId: string, agentId: string, person: string) {
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, responsibleUserId: person, name: "test", keyHash: createHash("sha256").update(token).digest("hex") });
    return bearer(token);
  }
  const runJwt = (companyId: string, agentId: string, person: string) =>
    bearer(createLocalAgentJwt(agentId, companyId, "process", randomUUID(), person)!);
  async function boardKey(userId: string) {
    const token = `pcp_${randomUUID()}`;
    await db.insert(boardApiKeys).values({ userId, name: "test", keyHash: createHash("sha256").update(token).digest("hex") });
    return bearer(token);
  }

  const hostUrl = (projectId = project.open, companyId = H) => `/api/companies/${companyId}/projects/${projectId}/partner-shares`;
  const partnerUrl = (companyId = P) => `/api/companies/${companyId}/shared-projects`;

  async function send(method: "get" | "post" | "patch" | "delete", url: string, headers: Headers, body?: unknown) {
    const req = request(app)[method](url).set(headers);
    return body === undefined ? req : req.send(body as object);
  }

  async function shareRow(id: string) {
    const [row] = await db.select().from(projectPartnerShares).where(eq(projectPartnerShares.id, id));
    return row!;
  }

  /** A fresh project and a share in `status` with P, on the active link. */
  async function seedShare(status: "pending" | "active" | "revoked" = "pending") {
    const [proj] = await db.insert(projects).values({ companyId: H, name: `Shared ${randomUUID().slice(0, 6)}` }).returning();
    const [row] = await db
      .insert(projectPartnerShares)
      .values({ companyId: H, projectId: proj!.id, partnerCompanyId: P, partnerLinkId: linkId, role: "collaborator", status })
      .returning();
    return row!;
  }

  async function setLink(status: "active" | "pending") {
    await db.execute(sql.raw(`UPDATE "${NS}".links SET status = '${status}' WHERE id = '${linkId}'`));
  }

  /** Each of the eight routes, for a share and the project it is in. */
  function routes(share: { id: string; projectId: string }) {
    return [
      { name: "host list", side: "host", method: "get", url: hostUrl(share.projectId) },
      { name: "invite", side: "host", method: "post", url: hostUrl(share.projectId), body: { partnerCompanyId: P, role: "viewer" } },
      { name: "role", side: "host", method: "patch", url: `${hostUrl(share.projectId)}/${share.id}`, body: { role: "viewer" } },
      { name: "revoke", side: "host", method: "delete", url: `${hostUrl(share.projectId)}/${share.id}` },
      { name: "partner list", side: "partner", method: "get", url: partnerUrl() },
      { name: "accept", side: "partner", method: "post", url: `${partnerUrl()}/${share.id}/accept`, body: {} },
      { name: "decline", side: "partner", method: "post", url: `${partnerUrl()}/${share.id}/decline`, body: {} },
      { name: "leave", side: "partner", method: "delete", url: `${partnerUrl()}/${share.id}` },
    ] as const;
  }

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-partner-shares-");
    db = createDb(tempDb.connectionString);
    db2 = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(partnerShareRoutes(db, {
      enabled: () => {
        if (switchMode === "throw") throw new Error("switch unreadable");
        return switchMode === "on";
      },
    }));
    app.use("/api", api);
    app.use(errorHandler);

    const [h, p, z] = await db.insert(companies).values([
      { name: "Host", issuePrefix: `H${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Partner", issuePrefix: `P${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Unlinked", issuePrefix: `Z${randomUUID().slice(0, 6).toUpperCase()}` },
    ]).returning();
    H = h!.id; P = p!.id; Z = z!.id;
    const now = new Date();
    const people = [HOWNER, HADMIN, HOPERATOR, HVIEWER, HRESTRICTED, POWNER, PADMIN, POPERATOR, PVIEWER, PRESTRICTED];
    await db.insert(authUsers).values(people.map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    const member = (companyId: string, principalId: string, membershipRole: string, restricted = false) =>
      ({ companyId, principalType: "user", principalId, status: "active", membershipRole, restricted });
    await db.insert(companyMemberships).values([
      member(H, HOWNER, "owner"), member(H, HADMIN, "admin"), member(H, HOPERATOR, "operator"), member(H, HVIEWER, "viewer"),
      member(H, HRESTRICTED, "admin", true),
      member(P, POWNER, "owner"), member(P, PADMIN, "admin"), member(P, POPERATOR, "operator"), member(P, PVIEWER, "viewer"),
      member(P, PRESTRICTED, "admin", true),
    ]);
    const [ah, ap] = await db.insert(agents).values([
      { companyId: H, name: "Host agent", role: "engineer", adapterType: "process", status: "idle" },
      { companyId: P, name: "Partner agent", role: "engineer", adapterType: "process", status: "idle" },
    ]).returning();
    agentH = ah!.id; agentP = ap!.id;
    const rows = await db.insert(projects).values([
      { companyId: H, name: "Open project" },
      { companyId: H, name: "Private project", visibility: "private" },
      { companyId: H, name: "Archived project", archivedAt: now },
      { companyId: H, name: "Personal project", personalOwnerUserId: HOWNER },
    ]).returning();
    [project.open, project.priv, project.archived, project.personal] = rows.map((row) => row.id) as [string, string, string, string];

    const [plugin] = await db.insert(plugins).values({
      pluginKey: PARTNERS_PLUGIN_KEY, packageName: "@paperclipai/plugin-partners", version: "0.5.0", manifestJson: {} as never, status: "ready",
    }).returning();
    await db.insert(pluginDatabaseNamespaces).values({ pluginId: plugin!.id, pluginKey: PARTNERS_PLUGIN_KEY, namespaceName: NS });
    await db.execute(sql.raw(`CREATE SCHEMA "${NS}"`));
    await db.execute(sql.raw(`CREATE TABLE "${NS}".links (id text PRIMARY KEY, company_a_id text NOT NULL, company_b_id text NOT NULL,
      accepted_a boolean NOT NULL DEFAULT false, accepted_b boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'pending')`));
    linkId = `link-${randomUUID()}`;
    await db.execute(sql.raw(`INSERT INTO "${NS}".links VALUES ('${linkId}', '${P}', '${H}', true, true, 'active')`));
  }, 120_000);

  beforeEach(async () => {
    switchMode = "on";
    await setLink("active");
    await db.update(companies).set({ memberRestrictionMode: "enforce" }).where(sql`${companies.id} IN (${H}, ${P})`);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db2?.$client.end({ timeout: 5 });
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("every route has a closed row in the member-restriction route table", () => {
    for (const route of routes({ id: ":shareId", projectId: ":projectId" })) {
      const path = route.url.replace(H, ":companyId").replace(P, ":companyId");
      const row = MEMBER_RESTRICTION_ROUTE_TABLE.find((r) => r.method === route.method.toUpperCase() && r.path === path);
      expect(row, `${route.method} ${path}`).toMatchObject({ class: "closed" });
    }
  });

  it("invite without an active link is refused; a partner_link_id in the body is ignored", async () => {
    const unlinked = await send("post", hostUrl(), as(HOWNER), { partnerCompanyId: Z, role: "viewer" });
    expect(unlinked.status).toBe(404);
    expect(unlinked.body).toEqual(REFUSAL);
    await setLink("pending");
    const lapsed = await send("post", hostUrl(), as(HOWNER), { partnerCompanyId: P, role: "viewer" });
    expect(lapsed.body).toEqual(REFUSAL);
    await setLink("active");
    expect(await db.select().from(projectPartnerShares).where(eq(projectPartnerShares.projectId, project.open))).toEqual([]);

    const res = await send("post", hostUrl(), as(HOWNER), { partnerCompanyId: P, role: "viewer", partnerLinkId: "forged", partner_link_id: "forged" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ partnerCompanyId: P, partnerCompanyName: "Partner", role: "viewer", status: "pending", linkActive: true });
    const row = await shareRow(res.body.id);
    expect(row.partnerLinkId).toBe(linkId);
    expect(row.invitedByUserId).toBe(HOWNER);
    const [activity] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, row.id), eq(activityLog.action, "project.partner_share_invited")));
    expect(activity).toMatchObject({ companyId: H, actorId: HOWNER, entityType: "project_partner_share" });

    const again = await send("post", hostUrl(), as(HADMIN), { partnerCompanyId: P, role: "collaborator" });
    expect(again.status).toBe(409);
    const list = await send("get", hostUrl(), as(HADMIN));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ shares: [{ id: row.id, status: "pending" }], candidates: [], markedShared: { tasks: 0, comments: 0 } });
    await db.delete(projectPartnerShares).where(eq(projectPartnerShares.id, row.id));
  });

  it("self-share, private, archived and personal projects are refused", async () => {
    expect((await send("post", hostUrl(), as(HOWNER), { partnerCompanyId: H, role: "viewer" })).body).toEqual(REFUSAL);
    for (const id of [project.priv, project.archived, project.personal]) {
      const res = await send("post", hostUrl(id), as(HOWNER), { partnerCompanyId: P, role: "viewer" });
      expect(res.status).toBe(404);
      expect(res.body).toEqual(REFUSAL);
    }
    // A project of another company, through the host's own path: the same 404.
    const [other] = await db.insert(projects).values({ companyId: Z, name: "Other company project" }).returning();
    expect((await send("post", hostUrl(other!.id), as(HOWNER), { partnerCompanyId: P, role: "viewer" })).body).toEqual(REFUSAL);
    const rows = await db.select().from(projectPartnerShares).where(eq(projectPartnerShares.companyId, H));
    expect(rows.filter((r) => [project.priv, project.archived, project.personal, other!.id].includes(r.projectId))).toEqual([]);
  });

  it("agent key, run JWT, restricted member, viewer, non-admin and the other side are refused on every lifecycle route", async () => {
    const share = await seedShare("pending");
    const hostRefused: Array<[string, Headers]> = [
      ["no credentials", {}],
      ["host agent key", await agentKey(H, agentH, HOWNER)],
      ["host run JWT", runJwt(H, agentH, HOWNER)],
      ["host viewer", as(HVIEWER)],
      ["host operator (non-admin)", as(HOPERATOR)],
      ["partner owner", as(POWNER)],
    ];
    const partnerRefused: Array<[string, Headers]> = [
      ["no credentials", {}],
      ["partner agent key", await agentKey(P, agentP, POWNER)],
      ["partner run JWT", runJwt(P, agentP, POWNER)],
      ["partner viewer", as(PVIEWER)],
      ["partner operator (non-admin)", as(POPERATOR)],
      ["host owner", as(HOWNER)],
    ];
    for (const route of routes(share)) {
      const callers = route.side === "host" ? hostRefused : partnerRefused;
      for (const [who, headers] of callers) {
        // Members may read their own company's list; viewer and operator are not refused there.
        if (route.name === "partner list" && (who === "partner viewer" || who === "partner operator (non-admin)")) continue;
        const res = await send(route.method, route.url, headers, "body" in route ? route.body : undefined);
        expect({ route: route.name, who, status: res.status, body: res.body }).toEqual({ route: route.name, who, status: 404, body: REFUSAL });
      }
      // Restricted under `enforce`: the route guard's 403 before the handler.
      const restricted = route.side === "host" ? as(HRESTRICTED) : as(PRESTRICTED);
      const res = await send(route.method, route.url, restricted, "body" in route ? route.body : undefined);
      expect({ route: route.name, status: res.status }).toEqual({ route: route.name, status: 403 });
    }
    expect(await shareRow(share.id)).toMatchObject({ status: "pending", role: "collaborator", acceptedAt: null, revokedAt: null });
  });

  it.each(["report", "off"] as const)("a restricted member in %s mode reaches the handler and gets the one 404", async (mode) => {
    await db.update(companies).set({ memberRestrictionMode: mode }).where(sql`${companies.id} IN (${H}, ${P})`);
    const share = await seedShare("pending");
    for (const route of routes(share)) {
      const restricted = route.side === "host" ? as(HRESTRICTED) : as(PRESTRICTED);
      const res = await send(route.method, route.url, restricted, "body" in route ? route.body : undefined);
      expect({ route: route.name, status: res.status, body: res.body }).toEqual({ route: route.name, status: 404, body: REFUSAL });
    }
    expect(await shareRow(share.id)).toMatchObject({ status: "pending", role: "collaborator" });
  });

  it("only the partner's owner or admin accepts, declines and leaves; only the host's owner or admin changes role and revokes", async () => {
    const share = await seedShare("pending");
    const pending = await send("get", partnerUrl(), as(PADMIN));
    expect(pending.body).toContainEqual(expect.objectContaining({ shareId: share.id, status: "pending", sharedFromCompanyName: "Host" }));
    expect((await send("get", partnerUrl(), as(POPERATOR))).body.map((s: { shareId: string }) => s.shareId)).not.toContain(share.id);

    const accepted = await send("post", `${partnerUrl()}/${share.id}/accept`, as(PADMIN), {});
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body).toEqual({ shareId: share.id, status: "active" });
    expect(await shareRow(share.id)).toMatchObject({ status: "active", acceptedByUserId: PADMIN });
    const [log] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, share.id), eq(activityLog.action, "project.partner_share_accepted")));
    expect(log).toMatchObject({ companyId: P, actorId: PADMIN });

    const viewerList = await send("get", partnerUrl(), as(PVIEWER));
    expect(viewerList.body).toContainEqual(expect.objectContaining({ shareId: share.id, status: "active", partnerRole: "viewer" }));
    expect((await send("get", partnerUrl(), as(POPERATOR))).body).toContainEqual(expect.objectContaining({ shareId: share.id, partnerRole: "collaborator" }));

    const role = await send("patch", `${hostUrl(share.projectId)}/${share.id}`, as(HADMIN), { role: "viewer" });
    expect(role.status).toBe(200);
    expect(role.body).toMatchObject({ id: share.id, role: "viewer", status: "active" });
    expect((await send("patch", `${hostUrl(share.projectId)}/${share.id}`, as(HADMIN), { role: "owner" })).status).toBe(400);

    const left = await send("delete", `${partnerUrl()}/${share.id}`, await boardKey(POWNER));
    expect(left.body).toEqual({ shareId: share.id, status: "revoked" });
    expect((await send("delete", `${partnerUrl()}/${share.id}`, as(POWNER))).body).toEqual(REFUSAL);

    // Re-invite in place after a leave; the partner declines; the host revokes a fresh invite.
    const reinvite = await send("post", hostUrl(share.projectId), await boardKey(HOWNER), { partnerCompanyId: P, role: "collaborator" });
    expect(reinvite.status).toBe(201);
    expect(reinvite.body).toMatchObject({ id: share.id, status: "pending", acceptedAt: null, revokedAt: null });
    expect((await send("post", `${partnerUrl()}/${share.id}/decline`, as(POWNER), {})).body).toEqual({ shareId: share.id, status: "revoked" });
    await send("post", hostUrl(share.projectId), as(HOWNER), { partnerCompanyId: P, role: "viewer" });
    const revoked = await send("delete", `${hostUrl(share.projectId)}/${share.id}`, as(HOWNER));
    expect(revoked.body).toMatchObject({ id: share.id, status: "revoked" });
    const actions = (await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.entityId, share.id))).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining([
      "project.partner_share_role_changed", "project.partner_share_left", "project.partner_share_invited",
      "project.partner_share_declined", "project.partner_share_revoked",
    ]));
  });

  it("a partner cannot accept, decline or leave a share addressed to another partner company", async () => {
    // Z needs no link: decline and leave do not read one, so only the partner_company_id predicate stops P here.
    const [proj] = await db.insert(projects).values({ companyId: H, name: `For Z ${randomUUID().slice(0, 6)}` }).returning();
    const [pending] = await db
      .insert(projectPartnerShares)
      .values({ companyId: H, projectId: proj!.id, partnerCompanyId: Z, partnerLinkId: `link-z-${randomUUID()}`, role: "collaborator", status: "pending" })
      .returning();
    const [proj2] = await db.insert(projects).values({ companyId: H, name: `For Z ${randomUUID().slice(0, 6)}` }).returning();
    const [active] = await db
      .insert(projectPartnerShares)
      .values({ companyId: H, projectId: proj2!.id, partnerCompanyId: Z, partnerLinkId: `link-z-${randomUUID()}`, role: "collaborator", status: "active" })
      .returning();
    for (const [method, url] of [
      ["post", `${partnerUrl()}/${pending!.id}/accept`],
      ["post", `${partnerUrl()}/${pending!.id}/decline`],
      ["delete", `${partnerUrl()}/${active!.id}`],
    ] as const) {
      const res = await send(method, url, as(POWNER), method === "post" ? {} : undefined);
      expect({ url, status: res.status, body: res.body }).toEqual({ url, status: 404, body: REFUSAL });
    }
    expect(await shareRow(pending!.id)).toMatchObject({ partnerCompanyId: Z, status: "pending", revokedAt: null, acceptedAt: null });
    expect(await shareRow(active!.id)).toMatchObject({ partnerCompanyId: Z, status: "active", revokedAt: null });
  });

  it("a host admin cannot change role or revoke a share of another project through this project's path", async () => {
    const other = await seedShare("active");
    const pathOfA = `${hostUrl(project.open)}/${other.id}`;
    const role = await send("patch", pathOfA, as(HADMIN), { role: "viewer" });
    expect({ status: role.status, body: role.body }).toEqual({ status: 404, body: REFUSAL });
    const revoke = await send("delete", pathOfA, as(HADMIN));
    expect({ status: revoke.status, body: revoke.body }).toEqual({ status: 404, body: REFUSAL });
    expect(await shareRow(other.id)).toMatchObject({ projectId: other.projectId, role: "collaborator", status: "active", revokedAt: null });
  });

  it("double accept and accept after revoke each change exactly one row", async () => {
    const twice = await seedShare("pending");
    expect((await send("post", `${partnerUrl()}/${twice.id}/accept`, as(POWNER), {})).status).toBe(200);
    expect((await send("post", `${partnerUrl()}/${twice.id}/accept`, as(PADMIN), {})).body).toEqual(REFUSAL);
    expect(await shareRow(twice.id)).toMatchObject({ status: "active", acceptedByUserId: POWNER });

    const late = await seedShare("pending");
    expect((await send("delete", `${hostUrl(late.projectId)}/${late.id}`, as(HOWNER))).status).toBe(200);
    expect((await send("post", `${partnerUrl()}/${late.id}/accept`, as(POWNER), {})).body).toEqual(REFUSAL);
    expect(await shareRow(late.id)).toMatchObject({ status: "revoked", acceptedAt: null });
  });

  it("on two connections, a racing second accept and an accept racing a revoke change no row", async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const race = await seedShare("pending");
    let second: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      const first = await acceptProjectPartnerShare(tx as unknown as Db, { partnerCompanyId: P, shareId: race.id, userId: POWNER });
      expect(first).toMatchObject({ status: "active" });
      // The second connection blocks on the row lock, then re-reads the committed row: no longer pending.
      second = acceptProjectPartnerShare(db2 as unknown as Db, { partnerCompanyId: P, shareId: race.id, userId: PADMIN });
      await sleep(500);
    });
    expect(await second).toBeNull();
    expect(await shareRow(race.id)).toMatchObject({ status: "active", acceptedByUserId: POWNER });

    const revoked = await seedShare("pending");
    let accept: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      const row = await revokeProjectPartnerShare(tx as unknown as Db, { companyId: H, projectId: revoked.projectId, shareId: revoked.id });
      expect(row).toMatchObject({ status: "revoked" });
      accept = acceptProjectPartnerShare(db2 as unknown as Db, { partnerCompanyId: P, shareId: revoked.id, userId: POWNER });
      await sleep(500);
    });
    expect(await accept).toBeNull();
    expect(await shareRow(revoked.id)).toMatchObject({ status: "revoked", acceptedAt: null });
  });

  it("accept is refused once the link lapsed or the project became private or archived", async () => {
    const share = await seedShare("pending");
    await setLink("pending");
    expect((await send("post", `${partnerUrl()}/${share.id}/accept`, as(POWNER), {})).body).toEqual(REFUSAL);
    expect((await send("get", partnerUrl(), as(POWNER))).body).toEqual([]);
    expect((await send("get", hostUrl(share.projectId), as(HOWNER))).body.shares).toEqual([expect.objectContaining({ id: share.id, linkActive: false })]);
    await setLink("active");
    await db.update(projects).set({ visibility: "private" }).where(eq(projects.id, share.projectId));
    expect((await send("post", `${partnerUrl()}/${share.id}/accept`, as(POWNER), {})).body).toEqual(REFUSAL);
    await db.update(projects).set({ visibility: "open", archivedAt: new Date() }).where(eq(projects.id, share.projectId));
    expect((await send("post", `${partnerUrl()}/${share.id}/accept`, as(POWNER), {})).body).toEqual(REFUSAL);
    expect(await shareRow(share.id)).toMatchObject({ status: "pending" });
  });

  it("a share made on an earlier link stays dead under a new active link", async () => {
    const share = await seedShare("pending");
    await db.update(projectPartnerShares).set({ partnerLinkId: `old-${linkId}` }).where(eq(projectPartnerShares.id, share.id));
    expect((await send("post", `${partnerUrl()}/${share.id}/accept`, as(POWNER), {})).body).toEqual(REFUSAL);
    expect((await send("get", partnerUrl(), as(POWNER))).body.map((s: { shareId: string }) => s.shareId)).not.toContain(share.id);
    expect((await send("get", hostUrl(share.projectId), as(HOWNER))).body.shares).toEqual([expect.objectContaining({ id: share.id, linkActive: false })]);
    expect(await shareRow(share.id)).toMatchObject({ status: "pending" });
  });

  it.each(["off", "throw"] as const)("switch %s: every route answers the same 404, even to owners", async (mode) => {
    const share = await seedShare("pending");
    switchMode = mode;
    for (const route of routes(share)) {
      const owner = route.side === "host" ? as(HOWNER) : as(POWNER);
      const res = await send(route.method, route.url, owner, "body" in route ? route.body : undefined);
      expect({ route: route.name, status: res.status, body: res.body }).toEqual({ route: route.name, status: 404, body: REFUSAL });
    }
    expect(await shareRow(share.id)).toMatchObject({ status: "pending", role: "collaborator" });
  });

  describe("the default switch reads the environment", () => {
    let envApp: express.Express;
    beforeAll(() => {
      envApp = express();
      envApp.use(express.json());
      envApp.use(actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const userId = req.header("x-test-session");
          return userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
        },
      }));
      envApp.use("/api", partnerShareRoutes(db));
      envApp.use(errorHandler);
    });
    afterEach(() => vi.stubEnv(PARTNER_SHARED_PROJECTS_SWITCH_ENV, ""));

    it("unset or not exactly `on` is off; `on` is on", async () => {
      for (const value of ["", "ON", "true", "off"]) {
        vi.stubEnv(PARTNER_SHARED_PROJECTS_SWITCH_ENV, value);
        const res = await request(envApp).get(partnerUrl()).set(as(POWNER));
        expect({ value, status: res.status, body: res.body }).toEqual({ value, status: 404, body: REFUSAL });
      }
      vi.stubEnv(PARTNER_SHARED_PROJECTS_SWITCH_ENV, "on");
      expect((await request(envApp).get(partnerUrl()).set(as(POWNER))).status).toBe(200);
    });
  });
});
