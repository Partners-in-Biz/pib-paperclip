/**
 * The access guard of Prospecting: the kit's test helper on the real plugin (registration, table, source and behaviour
 * checks), and real answers through the guard: switch absent passes, `enforce` refuses a limited person, the owner passes.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accessCompanyScope, ADMIN_ONLY } from "@partnersinbiz/pib-plugin-kit";
import { assertPluginAccess, ACCESS_TEST_IDS as T } from "@partnersinbiz/pib-plugin-kit/access-testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { PROSPECTING_ACCESS_TABLE } from "../src/access-table.js";
import { NAMESPACE } from "../src/namespace.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const COUNTS = { icps: 2, candidates: 5, tombstones: 1, suppressed: 3, domains: 2, contacts: 4 };

/** A db that answers the status query; anything else is an empty result. */
const fakeDb = () => ({ namespace: NAMESPACE, query: async (sql: string) => (/count\(\*\)/.test(sql) ? [COUNTS] : []), execute: async () => ({ rowCount: 0 }) });

describe("Prospecting access guard", () => {
  it("every action goes through the guard and the table; switch off passes, enforce refuses", async () => {
    const harness = createTestHarness({ manifest });
    (harness.ctx as unknown as { db: unknown }).db = fakeDb();
    await assertPluginAccess({ harness, setup: plugin.definition.setup, manifest, table: PROSPECTING_ACCESS_TABLE, srcDir: SRC });
  });

  it("every row names a prospecting resource, none is scoped and none is ADMIN_ONLY", () => {
    for (const [key, entry] of Object.entries(PROSPECTING_ACCESS_TABLE)) {
      expect(entry, key).not.toBe(ADMIN_ONLY);
      if (typeof entry !== "object" || !("resource" in entry)) throw new Error(`${key} has no resource`);
      expect(entry.resource, key).toMatch(/^prospecting\.(leads|settings)$/);
      expect(entry.scoped, key).toBeUndefined();
    }
  });
});

describe("Prospecting answers through the guard", () => {
  async function boot(companyId: string, mode: "enforce" | null) {
    const harness = createTestHarness({ manifest });
    const at = new Date().toISOString();
    const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId, principalType: "user" as const, principalId: userId, status: "active" as const, membershipRole: role, grants: [], createdAt: at, updatedAt: at });
    harness.seed({ accessMembers: [member(T.owner, "owner"), member(T.operator, "member")] } as never);
    (harness.ctx as unknown as { db: unknown }).db = fakeDb();
    if (mode) await harness.ctx.state.set(accessCompanyScope(companyId), { mode, rev: 1, userIds: [], receivedAt: at });
    await plugin.definition.setup(harness.ctx);
    const as = (userId: string) => ({ companyId, actor: { type: "user" as const, userId } });
    return { harness, as };
  }
  const expected = { version: "0.12.0", icps: 2, candidates: 5, tombstones: 1, suppressedAddresses: 3, suppressedDomains: 2, crmContacts: 4 };

  it("switch absent: an operator with no grant reads the status as today", async () => {
    const { harness, as } = await boot(T.absent, null);
    await expect(harness.performAction("prospecting.status", {}, as(T.operator))).resolves.toEqual(expected);
  });

  it("enforce: an operator with no grant gets the refusal form; the owner reads the status", async () => {
    const { harness, as } = await boot(T.enforce, "enforce");
    await expect(harness.performAction("prospecting.status", {}, as(T.operator))).resolves.toMatchObject({ ok: false, refused: true, code: "PERMISSION_DENIED" });
    await expect(harness.performAction("prospecting.status", {}, as(T.owner))).resolves.toEqual(expected);
  });
});
