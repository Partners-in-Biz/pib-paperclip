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

    // 7. Cross-plugin API route resolves PAR's CRM company -> PARA + PARA's reverse CRM company id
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
        partnerCrmCompanyId: "crm-co-pib",
        partnerCrmCompanyName: "Partners in Biz",
      },
    });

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
});
