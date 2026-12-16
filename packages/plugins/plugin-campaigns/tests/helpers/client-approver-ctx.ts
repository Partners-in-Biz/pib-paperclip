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
        // The kit's per-client project lookup (PAR-20351) reads the whole managers object.
        if (/SELECT managers FROM .*crm_companies/.test(sql)) {
          const m = managers[String(params[1])];
          return m ? [{ managers: m }] : [];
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

export const ROLES = { companyId: CO, operatorAgentId: null, reviewerAgentId: null, ownerUserId: OWNER, reviewOutward: false, operatorStatus: null, reviewerStatus: null, updatedAt: "2026-12-01T08:00:00.000Z" };

/**
 * The host side of an approval: a base context (a fake db or a real Postgres) plus the access switch, members, the
 * Cockpit's roles copy (owner `OWNER`), and `issues.create` recorded in `created`. `refuse` lists users the host refuses.
 */
export function approvalHost(base: object, options: { mode?: Mode; jan?: { role?: string; grant?: boolean }; refuse?: string[] } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const view = clientApproverCtx({ mode: options.mode, jan: options.jan }) as unknown as { state: { get: (k: never) => Promise<unknown> }; access: unknown; logger: unknown };
  const issues = new Map<string, Record<string, unknown>>();
  const ctx = {
    ...base,
    logger: view.logger,
    access: view.access,
    state: {
      get: async (key: { namespace?: string; stateKey: string }) => (key.namespace === "pib-cockpit" && key.stateKey === "roles" ? ROLES : view.state.get(key as never)),
      set: async () => undefined,
      delete: async () => undefined,
    },
    companies: { get: async () => ({ id: CO, name: "Test Co", issuePrefix: "TST", defaultResponsibleUserId: OWNER }) },
    events: { emit: async () => undefined },
    issues: {
      create: async (input: Record<string, unknown>) => {
        if (typeof input.assigneeUserId === "string" && options.refuse?.includes(input.assigneeUserId)) throw new Error("Assignee user not found");
        created.push(input);
        const issue = { id: `iss-${created.length}`, status: String(input.status ?? "todo"), ...input };
        issues.set(issue.id, issue);
        return issue;
      },
      get: async (id: string) => issues.get(id) ?? null,
      update: async () => undefined,
      createComment: async () => undefined,
      requestWakeup: async () => ({ queued: true }),
    },
  } as unknown as PluginContext;
  return { ctx, created };
}
