/**
 * PAR-16697 stage 3b (plan revision 4, D1): every entry of the 15 access tables that writes grants, members, the access
 * mode or keys carries the `CHANGES_ACCESS` flag, so no agent run passes it.
 *
 * Three checks:
 * 1. `FLAGGED` below is the list of flagged entries per plugin, and the tables flag exactly those (nothing dropped, nothing
 *    added without a decision).
 * 2. `unflaggedAccessChanges` finds an entry whose key names an access change (grant, invite, share, delegation, managers,
 *    key, secret, mode, access) that is neither flagged nor listed in `NOT_A_CHANGE` with its reason. A new entry that
 *    writes grants fails here until it is flagged or its reason is written down.
 * 3. The finder is proven on a seeded unflagged grant-writing entry.
 */
import { describe, expect, it } from "vitest";
import { ACCESS_TABLE as ads } from "../../plugin-ads/src/access-table.js";
import { ACCESS_TABLE as billing } from "../../plugin-billing/src/access-table.js";
import { CAMPAIGNS_ACCESS_TABLE as campaigns } from "../../plugin-campaigns/src/access-table.js";
import { COCKPIT_ACCESS_TABLE as cockpit } from "../../plugin-cockpit/src/access-table.js";
import { ACCESS_TABLE as crm } from "../../plugin-crm/src/access-table.js";
import { ACCESS_TABLE as crmTelephony } from "../../plugin-crm-telephony/src/access-table.js";
import { ACCESS_TABLE as live } from "../../plugin-live/src/access-table.js";
import { ACCESS_TABLE as mailbox } from "../../plugin-mailbox/src/access-table.js";
import { ACCESS_TABLE as partners } from "../../plugin-partners/src/access-table.js";
import { ACCESS_TABLE as seo } from "../../plugin-seo/src/access-table.js";
import { ACCESS_TABLE as social } from "../../plugin-social/src/access-table.js";
import { ACCESS_TABLE as voice } from "../../plugin-voice/src/access-table.js";
import { ACCOUNTING_ACCESS_TABLE as accounting } from "../../plugin-accounting/src/access-table.js";
import { PAYROLL_ACCESS_TABLE as payroll } from "../../plugin-payroll/src/access-table.js";
import { SETUP_ACCESS_TABLE as setup } from "../../plugin-setup/src/access-table.js";
import { STUDIO_ACCESS_TABLE as studio } from "../../plugin-studio/src/access-table.js";
import { BOOKS_ACCESS_TABLE as books } from "../../plugin-books/src/access-table.js";
import { PROSPECTING_ACCESS_TABLE as prospecting } from "../../plugin-prospecting/src/access-table.js";
import type { AccessTable } from "../src/access/guard.js";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { ADMIN_ONLY, CHANGES_ACCESS, createAccessGuard, isAccessChange, isOperatorApplied } from "../src/access/guard.js";
import { GUARDED_PLUGINS } from "../src/guarded-plugins.js";

const TABLES: Readonly<Record<string, AccessTable>> = {
  "partnersinbiz.accounting": accounting,
  "partnersinbiz.ads": ads,
  "partnersinbiz.billing": billing,
  "partnersinbiz.books": books,
  "partnersinbiz.campaigns": campaigns,
  "partnersinbiz.cockpit": cockpit,
  "partnersinbiz.crm": crm,
  "partnersinbiz.crm-telephony": crmTelephony,
  "partnersinbiz.live": live,
  "partnersinbiz.mailbox": mailbox,
  "partnersinbiz.partners": partners,
  "partnersinbiz.payroll": payroll,
  "partnersinbiz.prospecting": prospecting,
  "partnersinbiz.seo": seo,
  "partnersinbiz.setup": setup,
  "partnersinbiz.social": social,
  "partnersinbiz.studio": studio,
  "partnersinbiz.voice": voice,
};

/** The flagged entries per plugin: the list in the PR. */
const FLAGGED: Readonly<Record<string, readonly string[]>> = {
  "partnersinbiz.accounting": [],
  "partnersinbiz.ads": [],
  "partnersinbiz.billing": ["api:invoice-grant"],
  "partnersinbiz.books": [],
  "partnersinbiz.campaigns": [],
  "partnersinbiz.cockpit": ["tool:access-grant"],
  "partnersinbiz.crm": ["api:record-grant", "crm.set-managers", "crm.share-record", "tool:share-record"],
  "partnersinbiz.crm-telephony": [],
  "partnersinbiz.live": [],
  "partnersinbiz.mailbox": ["mailbox.copy-delegations", "mailbox.create-delegation", "mailbox.remove-delegation", "mailbox.set-account-sharing"],
  "partnersinbiz.partners": [
    "partners.accept-grant", "partners.accept-invite", "partners.accept-link", "partners.create-invite", "partners.revoke-grant",
    "partners.revoke-invite", "tool:create-invite", "tool:revoke-grant", "tool:revoke-invite",
  ],
  "partnersinbiz.payroll": [],
  "partnersinbiz.prospecting": [],
  "partnersinbiz.seo": [],
  "partnersinbiz.setup": ["setup.access.clear-grant", "setup.access.save-grant", "setup.access.set-mode"],
  "partnersinbiz.social": ["social.set-approval-delegate"],
  "partnersinbiz.studio": ["canvas-share-create", "canvas-share-revoke"],
  "partnersinbiz.voice": [],
};

/** A key that names an access change. Matched on the last part after `tool:` / `api:`. */
const ACCESS_WORDS = /grant|invite|delegat|shar(?:e|ing)|manager|(?<![a-z])keys?(?![a-z])|secret|set-mode|access/i;

const INGESTION_KEY =
  "a write-only ingestion key for a client's site (it lets the site send leads or events, it opens no CRM access); growth agents create and rotate it";

/**
 * Entries whose key matches `ACCESS_WORDS` and do not change access, each with the reason. Everything else that
 * matches must be flagged.
 */
const NOT_A_CHANGE: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "partnersinbiz.cockpit": {
    "cockpit.push.publicKey": "returns the public push key; writes nothing",
    "tool:access-check": "reads what a seat can use",
    "tool:access-request": "asks the deciding seat; the grant is `access-grant`",
    "api:access-inventory": "reads the access inventory",
  },
  "partnersinbiz.crm": {
    "crm.list-event-keys": "lists keys, writes none",
    "tool:list-event-keys": "lists keys, writes none",
    "crm.create-event-key": INGESTION_KEY,
    "crm.rotate-event-key": INGESTION_KEY,
    "crm.update-event-key": INGESTION_KEY,
    "crm.rotate-lead-key": INGESTION_KEY,
    "crm.make-lead-secret": INGESTION_KEY,
    "tool:create-event-key": INGESTION_KEY,
    "tool:rotate-event-key": INGESTION_KEY,
    "tool:update-event-key": INGESTION_KEY,
    "tool:rotate-lead-key": INGESTION_KEY,
  },
  "partnersinbiz.partners": {
    "partners.preview-invite": "reads an invite",
    "tool:list-invites": "reads invites",
    "tool:list-grants": "reads grants",
    "partners.propose-grant": "a proposal; nothing is shared until a person accepts it (`partners.accept-grant` is flagged)",
    "tool:propose-grant": "a proposal; nothing is shared until a person accepts it",
  },
  "partnersinbiz.seo": {
    "tool:indexnow-key": "reads the IndexNow key; writes none",
    "tool:gsc-check-access": "checks whether Search Console answers; writes nothing",
  },
  "partnersinbiz.campaigns": {
    "campaigns.set-mode": "the campaign's sending mode, not who has access",
    "tool:set-campaign-mode": "the campaign's sending mode, not who has access",
  },
  "partnersinbiz.setup": {
    "setup.access.send-again": "republishes the current revision; the revision is not changed",
    "setup.access.status": "reads the switch",
    "setup.access.people": "reads the people and their grants",
  },
  "partnersinbiz.billing": {
    "billing.payment-links": "reads payment links",
    "tool:list-payment-links": "reads payment links",
  },
  "partnersinbiz.studio": {
    "canvas-share-list": "lists share links, creates none",
  },
  "partnersinbiz.voice": {
    "set-my-voice-mode": "a person's own voice preference, not access",
    "get-my-voice-mode": "a person's own voice preference, not access",
  },
  "partnersinbiz.social": {
    "tool:approve-post-as-delegate": "acts as an existing delegate; names no new one (`social.set-approval-delegate` is flagged)",
    "tool:return-post-as-delegate": "acts as an existing delegate; names no new one (`social.set-approval-delegate` is flagged)",
  },
};

const wordsOf = (key: string) => key.replace(/^(?:tool|api):/, "");

/** The problems with `table`: every entry that names an access change and is neither flagged nor excused. */
export function unflaggedAccessChanges(table: AccessTable, excused: Readonly<Record<string, string>> = {}): string[] {
  return Object.entries(table)
    .filter(([key, entry]) => ACCESS_WORDS.test(wordsOf(key)) && !isAccessChange(entry) && !(key in excused))
    .map(([key]) => `${key} names an access change but lacks CHANGES_ACCESS (flag it, or list it in NOT_A_CHANGE with a reason)`);
}

describe("the 15 access tables flag the entries that change access (PAR-16697 stage 3b)", () => {
  it("covers exactly the guarded plugins", () => {
    expect(Object.keys(TABLES).sort()).toEqual([...GUARDED_PLUGINS].sort());
    expect(Object.keys(FLAGGED).sort()).toEqual([...GUARDED_PLUGINS].sort());
  });

  it.each(Object.keys(TABLES))("%s flags exactly its listed entries", (plugin) => {
    const flagged = Object.entries(TABLES[plugin]!).filter(([, entry]) => isAccessChange(entry)).map(([key]) => key).sort();
    expect(flagged).toEqual([...FLAGGED[plugin]!].sort());
  });

  it.each(Object.keys(TABLES))("%s has no unflagged entry that names an access change", (plugin) => {
    expect(unflaggedAccessChanges(TABLES[plugin]!, NOT_A_CHANGE[plugin])).toEqual([]);
  });

  it("every excused entry exists, is not flagged, and says why", () => {
    for (const [plugin, excused] of Object.entries(NOT_A_CHANGE)) {
      for (const [key, reason] of Object.entries(excused)) {
        expect(TABLES[plugin], plugin).toBeDefined();
        expect(TABLES[plugin]![key], `${plugin}: ${key}`).toBeDefined();
        expect(isAccessChange(TABLES[plugin]![key]), `${plugin}: ${key}`).toBe(false);
        expect(reason.length, `${plugin}: ${key}`).toBeGreaterThan(10);
      }
    }
  });

  it("fails on a seeded unflagged grant-writing entry, and passes once it is flagged", () => {
    const seeded: AccessTable = { ...TABLES["partnersinbiz.partners"]!, "tool:save-grant": { resource: "partners.grants", action: "edit" } };
    expect(unflaggedAccessChanges(seeded, NOT_A_CHANGE["partnersinbiz.partners"])).toEqual([expect.stringContaining("tool:save-grant")]);
    const seededAdmin: AccessTable = { ...TABLES["partnersinbiz.setup"]!, "setup.access.clear-grant": ADMIN_ONLY };
    expect(unflaggedAccessChanges(seededAdmin, NOT_A_CHANGE["partnersinbiz.setup"])).toEqual([expect.stringContaining("setup.access.clear-grant")]);
    const fixed: AccessTable = { ...seeded, "tool:save-grant": CHANGES_ACCESS({ resource: "partners.grants", action: "edit" }) };
    expect(unflaggedAccessChanges(fixed, NOT_A_CHANGE["partnersinbiz.partners"])).toEqual([]);
  });
});

/**
 * PAR-17855 stage 1: the `operatorApplies` mark is on exactly one entry, Cockpit's `tool:access-grant`. Every other
 * flagged entry, in every table, still refuses an agent run that would pass the exception (enforce, a person's run with
 * only the owner on its tasks, an operator set who is an admin).
 */
describe("the operator exception opens exactly one entry (PAR-17855)", () => {
  it("the mark is on Cockpit's tool:access-grant and nowhere else", () => {
    const marked = Object.entries(TABLES).flatMap(([plugin, table]) => Object.entries(table).filter(([, e]) => isOperatorApplied(e)).map(([key]) => `${plugin} ${key}`));
    expect(marked).toEqual(["partnersinbiz.cockpit tool:access-grant"]);
  });

  const others = Object.entries(TABLES).flatMap(([plugin, table]) => Object.keys(table).filter((k) => isAccessChange(table[k]) && !isOperatorApplied(table[k])).map((key): [string, string] => [plugin, key]));
  it.each(others)("%s %s refuses the deciding seat under passing conditions", async (plugin, key) => {
    const CO = "11111111-1111-4111-8111-111111111111";
    const members = [{ principalType: "user", principalId: "owner", status: "active", membershipRole: "owner" }, { principalType: "user", principalId: "op", status: "active", membershipRole: "admin" }];
    const ctx = {
      state: { get: async (s: { stateKey: string }) => (s.stateKey === "company" ? { mode: "enforce", rev: 1, userIds: [], receivedAt: new Date().toISOString() } : null) },
      access: { members: { list: async () => members } },
      events: { on: () => undefined, emit: async () => undefined },
      actions: { register: () => undefined },
      tools: { register: () => undefined },
      logger: { info: () => undefined },
    } as unknown as PluginContext;
    const guard = createAccessGuard(ctx, { pluginKey: plugin, table: TABLES[plugin]!, accessOperator: async () => "op" });
    const r = await guard.decide(CO, key, {
      type: "agent", userId: null, agentId: "agent", runId: "run",
      onBehalfOf: { userId: "owner", restricted: false, kind: "person", origin: null, people: ["owner"] },
    });
    expect(r).toMatchObject({ refused: expect.stringMatching(/Only a person can change access/) });
  });
});
