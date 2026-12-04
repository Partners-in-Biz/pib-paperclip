import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import { createFakeDb, type Route, type Row, type Store } from "./helpers/fake-db.js";

const PAR = "co-par";
const PARA = "co-para";
const OTHER = "co-other";

const newestFirst = (a: Row, b: Row) => (String(a.created_at) < String(b.created_at) ? 1 : -1);
const ROUTES: Route[] = [
  [/FROM \S+\.links\s+WHERE company_a_id = \$1 OR company_b_id = \$1/, (p, s) => (s.links ?? []).filter((l) => l.company_a_id === p[0] || l.company_b_id === p[0]).sort(newestFirst)],
  [/FROM \S+\.grants\s+WHERE source_company_id = \$1 OR grantee_company_id = \$1/, (p, s) => (s.grants ?? []).filter((g) => g.source_company_id === p[0] || g.grantee_company_id === p[0]).sort(newestFirst)],
];

async function boot(store: Store) {
  const harness = createTestHarness({ manifest, config: { requireOwnerForGrants: true } });
  harness.seed({
    companies: [
      { id: PAR, name: "Partners in Biz", issuePrefix: "PAR" } as never,
      { id: PARA, name: "Partners in Books", issuePrefix: "PARA" } as never,
      { id: OTHER, name: "Acme Client", issuePrefix: "ACM" } as never,
    ],
  });
  (harness.ctx as unknown as { db: unknown }).db = createFakeDb(store, { namespace: NAMESPACE, routes: ROUTES });
  await plugin.definition.setup(harness.ctx);
  return harness;
}

describe("Partner invite links & CRM company bindings (0.5.0)", () => {
  it("creates an invite link, previews without leaking inviter CRM IDs, accepts into an active link with both CRM bindings, and resolves via API route", async () => {
    const store: Store = { links: [], grants: [], handoffs: [], invites: [], link_crm_bindings: [] };
    const harness = await boot(store);

    // 1. PAR creates an invite pre-bound to its CRM company for Partners in Books
    const created = (await harness.performAction(
      "partners.create-invite",
      {
        inviteeLabel: "Partners in Books",
        crmCompanyId: "crm-co-books",
        crmCompanyName: "Partners in Books",
        autoMirrorInvoices: true,
        expiresInDays: 7,
      },
      { companyId: PAR, actor: { type: "user", userId: "u-peet" } },
    )) as Record<string, unknown>;

    expect(created.status).toBe("open");
    expect(String(created.token)).toMatch(/^pib_inv_/);
    expect(String(created.invitePath)).toBe(`/partners?invite=${encodeURIComponent(String(created.token))}`);

    // 2. PARA previews the invite: sees inviter name, does NOT see PAR's internal CRM company ID
    const preview = (await harness.performAction(
      "partners.preview-invite",
      { token: created.token },
      { companyId: PARA, actor: { type: "user", userId: "u-books" } },
    )) as Record<string, unknown>;

    expect(preview).toMatchObject({
      inviterCompanyId: PAR,
      inviterCompanyName: "Partners in Biz",
      inviterCompanyPrefix: "PAR",
      inviteeLabel: "Partners in Books",
      status: "open",
      expired: false,
      selfInvite: false,
    });
    expect(preview).not.toHaveProperty("crmCompanyId");
    expect(preview).not.toHaveProperty("inviter_crm_company_id");

    // 3. PAR cannot accept its own invite
    await expect(
      harness.performAction("partners.accept-invite", { token: created.token }, { companyId: PAR, actor: { type: "user", userId: "u-peet" } }),
    ).rejects.toThrow(/cannot accept its own partner invite/);

    // 4. An agent cannot accept a partner invite (human-only gate)
    await expect(
      harness.performAction("partners.accept-invite", { token: created.token }, { companyId: PARA, actor: { type: "agent", agentId: "a-shakespear" } }),
    ).rejects.toThrow(/A person accepts a partner invite/);

    // 5. PARA person accepts the invite and binds Partners in Biz in PARA's CRM
    const accepted = (await harness.performAction(
      "partners.accept-invite",
      {
        token: created.token,
        crmCompanyId: "crm-co-pib",
        crmCompanyName: "Partners in Biz",
        autoMirrorInvoices: true,
      },
      { companyId: PARA, actor: { type: "user", userId: "u-books" } },
    )) as Record<string, unknown>;

    expect(accepted).toMatchObject({
      status: "active",
      inviterCompanyId: PAR,
      acceptorCompanyId: PARA,
      inviterBindingApplied: true,
    });
    const linkId = String(accepted.linkId);
    expect(store.links).toHaveLength(1);
    expect(store.links?.[0]).toMatchObject({ id: linkId, status: "active", accepted_a: true, accepted_b: true });
    expect(store.link_crm_bindings).toHaveLength(2);

    // 6. Invite cannot be reused once accepted
    await expect(
      harness.performAction("partners.accept-invite", { token: created.token }, { companyId: OTHER, actor: { type: "user", userId: "u-acme" } }),
    ).rejects.toThrow(/already been used/);

    // 7. Cross-plugin API route resolves PAR's CRM company -> PARA, without PARA's private CRM ids
    const resolved = await plugin.definition.onApiRequest!({
      routeKey: "resolve-crm-partner",
      method: "GET",
      path: "/resolve-crm-partner",
      params: {},
      query: { companyId: PAR, crmCompanyId: "crm-co-books" },
      body: null,
      actor: { actorType: "user", actorId: "u-peet", userId: "u-peet" },
      companyId: PAR,
      headers: {},
    });
    expect(resolved).toEqual({
      status: 200,
      body: {
        linked: true,
        linkId,
        partnerCompanyId: PARA,
        partnerCompanyName: "Partners in Books",
        partnerCompanyPrefix: "PARA",
        crmCompanyId: "crm-co-books",
        crmCompanyName: "Partners in Books",
        autoMirrorInvoices: true,
      },
    });
    const resolvedBody = (resolved as { body: Record<string, unknown> }).body;
    expect(Object.keys(resolvedBody).filter((key) => /^partnerCrm/.test(key))).toEqual([]);
    expect(JSON.stringify(resolvedBody)).not.toContain("crm-co-pib");

    // 8. Unbound CRM company returns { linked: false }
    const unbound = await plugin.definition.onApiRequest!({
      routeKey: "resolve-crm-partner",
      method: "GET",
      path: "/resolve-crm-partner",
      params: {},
      query: { companyId: PAR, crmCompanyId: "crm-co-unknown" },
      body: null,
      actor: { actorType: "user", actorId: "u-peet", userId: "u-peet" },
      companyId: PAR,
      headers: {},
    });
    expect(unbound).toEqual({ status: 200, body: { linked: false } });
  });

  it("enforces expiry, revocation, pending-link rejection, duplicate-CRM guard, and agent tools", async () => {
    const store: Store = {
      links: [
        { id: "l-active-1", company_a_id: PAR, company_b_id: PARA, accepted_a: true, accepted_b: true, status: "active", created_at: "2026-12-01T08:00:00Z" },
        { id: "l-active-2", company_a_id: OTHER, company_b_id: PAR, accepted_a: true, accepted_b: true, status: "active", created_at: "2026-12-01T09:00:00Z" },
        { id: "l-pending", company_a_id: "co-z", company_b_id: PAR, accepted_a: false, accepted_b: true, status: "pending", created_at: "2026-12-01T10:00:00Z" },
      ],
      grants: [],
      handoffs: [],
      invites: [
        {
          id: "inv-expired",
          token: "pib_inv_expired",
          inviter_company_id: PAR,
          inviter_crm_company_id: null,
          inviter_crm_company_name: null,
          invitee_label: "Old",
          auto_mirror_invoices: true,
          status: "open",
          accepted_by_company_id: null,
          accepted_by_user_id: null,
          link_id: null,
          created_by_user_id: "u-peet",
          expires_at: "2020-01-01T00:00:00Z",
          created_at: "2019-12-01T00:00:00Z",
          updated_at: "2019-12-01T00:00:00Z",
        },
      ],
      link_crm_bindings: [],
    };
    const harness = await boot(store);

    // Expired invite fails accept
    await expect(
      harness.performAction("partners.accept-invite", { token: "pib_inv_expired" }, { companyId: PARA, actor: { type: "user", userId: "u-books" } }),
    ).rejects.toThrow(/expired/);

    // Agent creates and revokes an invite via tools
    const invTool = await harness.executeTool<{ data: { inviteId: string; token: string } }>(
      "create-invite",
      { inviteeLabel: "New Client" },
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(invTool.data.token).toMatch(/^pib_inv_/);

    const listed = await harness.executeTool<{ data: { invites: Array<{ inviteId: string }> } }>(
      "list-invites",
      { status: "open" },
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(listed.data.invites.length).toBeGreaterThanOrEqual(2);

    const revoked = await harness.executeTool<{ data: { status: string } }>(
      "revoke-invite",
      { inviteId: invTool.data.inviteId },
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(revoked.data.status).toBe("revoked");

    await expect(
      harness.performAction("partners.accept-invite", { token: invTool.data.token }, { companyId: OTHER, actor: { type: "user", userId: "u-acme" } }),
    ).rejects.toThrow(/revoked/);

    // Cannot bind CRM company on a pending link
    const pendingBind = await harness.executeTool<{ error?: string }>(
      "bind-crm-company",
      { linkId: "l-pending", crmCompanyId: "crm-1" },
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(pendingBind.error).toMatch(/Both companies must accept the link/);

    // Bind CRM company on active link 1
    const bound = await harness.executeTool<{ data: { crmCompanyId: string; autoMirrorInvoices: boolean } }>(
      "bind-crm-company",
      { linkId: "l-active-1", crmCompanyId: "crm-1", crmCompanyName: "Books", autoMirrorInvoices: false },
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(bound.data).toMatchObject({ crmCompanyId: "crm-1", autoMirrorInvoices: false });

    // Same CRM company cannot be bound to active link 2
    const dupBind = await harness.executeTool<{ error?: string }>(
      "bind-crm-company",
      { linkId: "l-active-2", crmCompanyId: "crm-1" },
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(dupBind.error).toMatch(/already linked to another partner/);

    // Unbind frees it
    const unbound = await harness.executeTool<{ data: { unbound: boolean } }>(
      "unbind-crm-company",
      { linkId: "l-active-1" },
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(unbound.data.unbound).toBe(true);

    const bindingsAfter = await harness.executeTool<{ data: { bindings: unknown[] } }>(
      "list-crm-bindings",
      {},
      { companyId: PAR, agentId: "a-pib" },
    );
    expect(bindingsAfter.data.bindings).toHaveLength(0);
  });

  const openInvite = (id: string, extra: Row = {}): Row => ({
    id,
    token: `pib_inv_${id}`,
    inviter_company_id: PAR,
    inviter_crm_company_id: null,
    inviter_crm_company_name: null,
    invitee_label: null,
    auto_mirror_invoices: true,
    status: "open",
    accepted_by_company_id: null,
    accepted_by_user_id: null,
    link_id: null,
    created_by_user_id: "u-peet",
    inviter_binding_note: null,
    expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...extra,
  });
  const asUser = (companyId: string, userId: string) => ({ companyId, actor: { type: "user" as const, userId } });

  it("lets exactly one of two concurrent accepts use an invite", async () => {
    const store: Store = { links: [], grants: [], handoffs: [], invites: [openInvite("race")], link_crm_bindings: [] };
    const harness = await boot(store);

    const results = await Promise.allSettled([
      harness.performAction("partners.accept-invite", { token: "pib_inv_race" }, asUser(PARA, "u-books")),
      harness.performAction("partners.accept-invite", { token: "pib_inv_race" }, asUser(OTHER, "u-acme")),
    ]);

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(String(lost[0]!.reason)).toMatch(/already been used/);
    expect(store.links).toHaveLength(1);
    const winner = (won[0] as PromiseFulfilledResult<Record<string, unknown>>).value;
    expect(store.invites?.[0]).toMatchObject({ status: "accepted", accepted_by_company_id: winner.acceptorCompanyId, link_id: winner.linkId });
  });

  it("an accept that loses the race to a revoke creates no link", async () => {
    const store: Store = { links: [], grants: [], handoffs: [], invites: [openInvite("rv")], link_crm_bindings: [] };
    const harness = await boot(store);
    // Revoke lands between the accept's read of the invite and its consume step.
    const db = (harness.ctx as unknown as { db: { query: (sql: string, params?: unknown[]) => Promise<Row[]> } }).db;
    const realQuery = db.query.bind(db);
    db.query = async (sql, params) => {
      const rows = await realQuery(sql, params);
      if (/WHERE token = \$1/.test(sql)) store.invites![0]!.status = "revoked";
      return rows;
    };

    await expect(harness.performAction("partners.accept-invite", { token: "pib_inv_rv" }, asUser(PARA, "u-books"))).rejects.toThrow(/revoked/);
    expect(store.links).toHaveLength(0);
    expect(store.invites?.[0]).toMatchObject({ status: "revoked", accepted_by_company_id: null, link_id: null });
  });

  it("revoke and accept racing: exactly one succeeds and revoke never undoes an accept", async () => {
    const store: Store = { links: [], grants: [], handoffs: [], invites: [openInvite("both")], link_crm_bindings: [] };
    const harness = await boot(store);

    const [accept, revoke] = await Promise.allSettled([
      harness.performAction("partners.accept-invite", { token: "pib_inv_both" }, asUser(PARA, "u-books")),
      harness.performAction("partners.revoke-invite", { inviteId: "both" }, asUser(PAR, "u-peet")),
    ]);
    expect([accept.status, revoke.status].filter((s) => s === "fulfilled")).toHaveLength(1);
    const invite = store.invites![0]!;
    if (accept.status === "fulfilled") {
      expect(invite.status).toBe("accepted");
      expect(store.links).toHaveLength(1);
    } else {
      expect(invite.status).toBe("revoked");
      expect(store.links).toHaveLength(0);
    }

    // Once accepted, a later revoke is refused rather than flipping the row.
    if (invite.status === "accepted") {
      await expect(harness.performAction("partners.revoke-invite", { inviteId: "both" }, asUser(PAR, "u-peet"))).rejects.toThrow(/no longer open|already/);
      expect(invite.status).toBe("accepted");
    }
  });

  it("refuses an acceptor CRM company bound to another partner without using up the invite", async () => {
    const store: Store = {
      links: [{ id: "l-para-other", company_a_id: OTHER, company_b_id: PARA, accepted_a: true, accepted_b: true, status: "active", created_at: "2026-12-01T08:00:00Z" }],
      grants: [],
      handoffs: [],
      invites: [openInvite("bind")],
      link_crm_bindings: [
        { id: "b-1", link_id: "l-para-other", company_id: PARA, crm_company_id: "crm-taken", crm_company_name: "Taken", auto_mirror_invoices: true, bound_by_user_id: "u-books", created_at: "2026-12-01T08:00:00Z", updated_at: "2026-12-01T08:00:00Z" },
      ],
    };
    const harness = await boot(store);

    await expect(
      harness.performAction("partners.accept-invite", { token: "pib_inv_bind", crmCompanyId: "crm-taken" }, asUser(PARA, "u-books")),
    ).rejects.toThrow(/already linked to another partner/);
    expect(store.invites?.[0]).toMatchObject({ status: "open", accepted_by_company_id: null });
    expect(store.links).toHaveLength(1);

    // The same invite still works with a free CRM company.
    const ok = (await harness.performAction(
      "partners.accept-invite",
      { token: "pib_inv_bind", crmCompanyId: "crm-free", crmCompanyName: "Partners in Biz" },
      asUser(PARA, "u-books"),
    )) as Record<string, unknown>;
    expect(ok).toMatchObject({ status: "active", acceptorBindingWarning: null });
    expect(ok.acceptorBinding).toMatchObject({ crmCompanyId: "crm-free" });
  });

  it("a CRM binding conflict that appears after the invite is used comes back as a warning, not an error", async () => {
    const store: Store = { links: [], grants: [], handoffs: [], invites: [openInvite("late")], link_crm_bindings: [] };
    const harness = await boot(store);
    // Another tab binds crm-late to a different partner while this accept is creating the link.
    const db = (harness.ctx as unknown as { db: { execute: (sql: string, params?: unknown[]) => Promise<{ rowCount: number }> } }).db;
    const realExecute = db.execute.bind(db);
    db.execute = async (sql, params) => {
      const result = await realExecute(sql, params);
      if (/INSERT INTO \S+\.links/.test(sql)) {
        store.link_crm_bindings!.push({ id: "b-other", link_id: "l-elsewhere", company_id: PARA, crm_company_id: "crm-late", crm_company_name: null, auto_mirror_invoices: true, bound_by_user_id: null, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" });
      }
      return result;
    };

    const accepted = (await harness.performAction(
      "partners.accept-invite",
      { token: "pib_inv_late", crmCompanyId: "crm-late" },
      asUser(PARA, "u-books"),
    )) as Record<string, unknown>;
    expect(accepted).toMatchObject({ status: "active", acceptorBinding: null });
    expect(String(accepted.acceptorBindingWarning)).toMatch(/already linked to another partner/);
    expect(store.invites?.[0]).toMatchObject({ status: "accepted", link_id: accepted.linkId });
    expect(store.links).toHaveLength(1);
  });

  it("rejects a second open invite with the same CRM company and records a skipped inviter pre-binding", async () => {
    const store: Store = {
      links: [{ id: "l-par-other", company_a_id: OTHER, company_b_id: PAR, accepted_a: true, accepted_b: true, status: "active", created_at: "2026-12-01T08:00:00Z" }],
      grants: [],
      handoffs: [],
      invites: [],
      link_crm_bindings: [],
    };
    const harness = await boot(store);

    const first = (await harness.performAction("partners.create-invite", { crmCompanyId: "crm-books" }, asUser(PAR, "u-peet"))) as Record<string, unknown>;
    await expect(harness.performAction("partners.create-invite", { crmCompanyId: "crm-books" }, asUser(PAR, "u-peet"))).rejects.toThrow(
      /open invite link already carries that CRM company/,
    );

    // Someone binds the same CRM company to another partner before the invite is accepted.
    await harness.executeTool("bind-crm-company", { linkId: "l-par-other", crmCompanyId: "crm-books" }, { companyId: PAR, agentId: "a-pib" });

    const accepted = (await harness.performAction("partners.accept-invite", { token: first.token }, asUser(PARA, "u-books"))) as Record<string, unknown>;
    expect(accepted).toMatchObject({ status: "active", inviterBindingApplied: false });

    const listed = await harness.executeTool<{ data: { invites: Array<{ inviteId: string; inviterBindingNote: string | null }> } }>(
      "list-invites",
      {},
      { companyId: PAR, agentId: "a-pib" },
    );
    const row = listed.data.invites.find((i) => i.inviteId === first.inviteId);
    expect(row?.inviterBindingNote).toMatch(/CRM pre-binding skipped: That CRM company is already linked to another partner/);
  });
});
