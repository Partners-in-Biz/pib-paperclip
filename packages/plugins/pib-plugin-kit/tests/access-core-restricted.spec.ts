/**
 * PAR-15255 3.4 (G6, G7): the answers per caller, as one parametrised test over every guarded plugin.
 * Core restricted (`onBehalfOfRestricted`) means the grant decides whatever Setup's switch says; under scope
 * `linked` a non-scopable key is refused with `access_scope_not_scopable`.
 */
import { describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createAccessGuard, type AccessCheck, type AccessTable } from "../src/access/guard.js";
import { GUARDED_PLUGINS } from "../src/guarded-plugins.js";
import { NOT_SCOPABLE_CODE, NOT_SCOPABLE_MESSAGE } from "../src/permissions.js";

const CO = "11111111-1111-4111-8111-111111111111";
const TABLE: AccessTable = {
  scoped: { resource: "crm.contacts", action: "view", scoped: true },
  mail: { resource: "accounting.ledger", action: "view" },
  "api:mail": { resource: "accounting.ledger", action: "view" },
};
type Mode = "off" | "report" | "enforce";
const LINKED = { preset: "client", allow: ["crm.contacts:view"], deny: [], linkedCompanyIds: ["c1"], scopeOverrides: {} };
const LINKED_MAIL = { ...LINKED, allow: ["crm.contacts:view", "accounting.ledger:view"] };

function fake(pluginKey: string, mode: Mode | null) {
  const state = new Map<string, unknown>();
  if (mode) state.set("company", { mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  const members = new Map<string, { role: string; grant?: object }>();
  const actions = new Map<string, (p: Record<string, unknown>, c: unknown) => Promise<unknown>>();
  const seen: AccessCheck[] = [];
  const ctx = {
    state: { get: async (s: { stateKey: string }) => state.get(s.stateKey) ?? null },
    access: { members: { list: async () => [...members].map(([id, m]) => ({ principalType: "user", principalId: id, status: "active", membershipRole: m.role })) } },
    db: { query: async () => [] },
    events: { on: () => undefined, emit: async () => undefined },
    actions: { register: (k: string, h: (p: Record<string, unknown>, c: unknown) => Promise<unknown>) => void actions.set(k, h) },
    tools: { register: () => undefined },
    logger: { info: () => undefined },
  } as unknown as PluginContext;
  const guard = createAccessGuard(ctx, { pluginKey, table: TABLE });
  for (const key of ["scoped", "mail"]) guard.action(key, async (_p, _c, check) => (seen.push(check), { done: key, scope: check.decision.scope }));
  guard.apiRoute("mail", async (_i, check) => (seen.push(check), { status: 200, body: { scope: check.decision.scope } }));
  return {
    member(id: string, role: string, grant?: object) {
      members.set(id, { role });
      if (grant) state.set(`u:${id}`, grant);
    },
    act: (key: string, who: string, restricted: boolean | undefined) =>
      actions.get(key)!({}, { companyId: CO, actor: { companyId: CO, type: "user", userId: who, agentId: null, runId: null, ...(restricted === undefined ? {} : { onBehalfOfUserId: who, onBehalfOfRestricted: restricted }) } }),
    route: (who: string, restricted: boolean) =>
      guard.handleApiRequest({ companyId: CO, routeKey: "mail", actor: { actorType: "user", actorId: who, userId: who, onBehalfOfUserId: who, onBehalfOfRestricted: restricted } } as never),
    agent: () => actions.get("scoped")!({}, { companyId: CO, actor: { companyId: CO, type: "agent", userId: null, agentId: "a", runId: null, onBehalfOfUserId: null, onBehalfOfRestricted: false } }),
    seen,
  };
}

const refusal = (r: unknown) => (r as { refused?: boolean; code?: string; message?: string }) ?? {};
const isOpen = (r: unknown) => (r as { done?: string }).done !== undefined;

describe.each(GUARDED_PLUGINS)("3.4 table: %s", (pluginKey) => {
  describe.each(["off", "report", "enforce"] as Mode[])("Setup %s", (setup) => {
    const fresh = () => {
      const f = fake(pluginKey, setup);
      f.member("owner", "owner");
      f.member("r-none", "operator");
      f.member("r-linked", "operator", LINKED);
      f.member("r-mail", "operator", LINKED_MAIL);
      f.member("u-mail", "operator", LINKED_MAIL);
      return f;
    };
    it("owner, admin, local board: open", async () => {
      const f = fresh();
      expect(isOpen(await f.act("mail", "owner", true))).toBe(true);
      expect(isOpen(await f.act("mail", "local-board", true))).toBe(true);
    });
    it("unflagged member, or flagged under core off/report/kill switch: as today", async () => {
      const f = fresh();
      // `restricted: false` is what the host sends for them; `undefined` is a core older than H3.
      for (const restricted of [false, undefined]) {
        const r = await f.act("mail", "u-mail", restricted);
        // Setup enforce refuses a linked grant on a key with no company (a scoped: false table entry); off and report pass.
        expect(isOpen(r)).toBe(setup !== "enforce");
        expect(isOpen(await f.act("scoped", "r-none", restricted))).toBe(setup !== "enforce");
      }
    });
    it("flagged, core enforce, no grant: refused", async () => {
      const f = fresh();
      expect(refusal(await f.act("scoped", "r-none", true)).refused).toBe(true);
    });
    it("flagged, core enforce, linked grant: scoped to his companies", async () => {
      const f = fresh();
      expect(await f.act("scoped", "r-linked", true)).toEqual({ done: "scoped", scope: "linked" });
      expect(f.seen.at(-1)!.decision).toMatchObject({ scope: "linked", companyIds: ["c1"] });
    });
    it("flagged, core enforce, linked, non-scopable key: refused with the stated message, whatever Setup says", async () => {
      const f = fresh();
      expect(refusal(await f.act("mail", "r-mail", true))).toMatchObject({ refused: true, code: NOT_SCOPABLE_CODE, message: NOT_SCOPABLE_MESSAGE });
      const route = await f.route("r-mail", true);
      expect(route).toMatchObject({ status: 403, body: { code: NOT_SCOPABLE_CODE, message: NOT_SCOPABLE_MESSAGE } });
    });
  });

  it("Setup row absent: flagged is refused as before, unflagged passes", async () => {
    const f = fake(pluginKey, null);
    f.member("r", "operator", LINKED);
    expect(refusal(await f.act("scoped", "r", true)).refused).toBe(true);
    expect(isOpen(await f.act("scoped", "r", false))).toBe(true);
  });

  it("an agent key with no acting person: as today", async () => {
    for (const setup of ["off", "report", "enforce"] as Mode[]) {
      const f = fake(pluginKey, setup);
      const r = await f.agent();
      expect(isOpen(r)).toBe(setup !== "enforce");
    }
  });
});
