/**
 * A small PluginContext for the client-approver tests: the access switch row, members, grants, and the CRM copy
 * (`crm_companies.managers`, `crm_contacts.account_ids`) the way the kit's SQL reads them. Companies:
 * `acme` (Jan manages it), `other` (the owner manages it).
 */
import { vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";

export const CO = "co-1";
export const OWNER = "user-owner";
export const JAN = "user-jan";
export const ADMIN = "user-admin";

type Mode = "off" | "report" | "enforce" | null;

export function clientApproverCtx(options: { mode?: Mode; jan?: { role?: string; grant?: boolean } } = {}): PluginContext {
  const mode = options.mode === undefined ? "enforce" : options.mode;
  const jan = { role: "member", grant: true, ...options.jan };
  const members = [OWNER, ADMIN, JAN].map((id) => ({
    principalType: "user",
    principalId: id,
    status: "active",
    membershipRole: id === OWNER ? "owner" : id === ADMIN ? "admin" : jan.role,
  }));
  const managers: Record<string, { ownerUserId: string | null; managerUserIds: string[] }> = {
    acme: { ownerUserId: JAN, managerUserIds: [] },
    other: { ownerUserId: OWNER, managerUserIds: [] },
  };
  const state = (key: { scopeId?: string; namespace?: string; stateKey: string }) => {
    if (key.namespace === "access" && key.stateKey === "company") return mode ? { mode, rev: 3, userIds: [], receivedAt: new Date().toISOString() } : null;
    if (key.namespace === "access" && key.stateKey === `u:${JAN}`) return jan.grant ? { preset: "clientManager" } : null;
    return null;
  };
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: { get: async (key: { scopeId?: string; namespace?: string; stateKey: string }) => state(key), set: async () => undefined, delete: async () => undefined },
    access: { members: { list: async () => members } },
    db: {
      namespace: "plugin_x",
      query: async (sql: string, params: unknown[] = []) => {
        if (/crm_contacts/.test(sql)) return params[1] === "ada" ? [{ account_ids: ["acme"] }] : [];
        if (/managers->>'ownerUserId' AS owner/.test(sql)) {
          const m = managers[String(params[1])];
          return m ? [{ owner: m.ownerUserId, managers: m.managerUserIds }] : [];
        }
        if (/FROM .*crm_companies/.test(sql)) {
          const user = String(params[1]);
          return Object.entries(managers).filter(([, m]) => m.ownerUserId === user || m.managerUserIds.includes(user)).map(([id]) => ({ id }));
        }
        return [];
      },
    },
  } as unknown as PluginContext;
}
