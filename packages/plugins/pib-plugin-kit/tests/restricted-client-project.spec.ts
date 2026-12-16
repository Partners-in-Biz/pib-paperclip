/**
 * Per-client plugin projects for clients a restricted member manages (PAR-20351).
 * The host is simulated with the same rule core applies: only restricted members count,
 * and access lands only on the plugin's own per-client project.
 */
import { describe, expect, it } from "vitest";
import { crmManagerUserIdsOfScope, ensureRestrictedClientProject, rememberClientProjects, resolveClientProjectId } from "../src/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const NS = "plugin_social";
const STEAN = "user-stean"; // restricted member
const PEET = "user-peet"; // owner, not restricted
const SHARED = "social-managed";

interface Grant {
  projectId: string;
  userId: string;
}

function world(options: { managers?: Record<string, { ownerUserId: string | null; managerUserIds: string[] }>; contacts?: Record<string, string[]>; noEnsure?: boolean } = {}) {
  const fake = fakeCtx({ projects: { [SHARED]: {} } });
  const managers = options.managers ?? { humanaut: { ownerUserId: PEET, managerUserIds: [STEAN] }, peetco: { ownerUserId: PEET, managerUserIds: [] } };
  const names: Record<string, string> = { humanaut: "Humanaut", peetco: "Peet Co" };
  const restricted = new Set([STEAN]);
  const bindings = new Map<string, string>();
  const grants: Grant[] = [{ projectId: SHARED, userId: PEET }];
  const created: Array<{ id: string; name: string }> = [];
  const calls: unknown[] = [];

  (fake.ctx as { db: unknown }).db = {
    query: async (sql: string, params: unknown[]) => {
      const id = String(params[1]);
      if (sql.includes("crm_contacts") && sql.includes("account_ids")) return options.contacts?.[id] ? [{ account_ids: options.contacts[id] }] : [];
      if (sql.includes("SELECT managers")) return managers[id] ? [{ managers: JSON.stringify(managers[id]) }] : [];
      if (sql.includes("crm_companies")) return names[id] ? [{ id, name: names[id], domain: null, lifecycle: "customer" }] : [];
      if (sql.includes("crm_contacts")) return [];
      return [];
    },
  };
  if (!options.noEnsure) {
    (fake.ctx.projects as { clients?: unknown }).clients = {
      ensure: async (input: { companyId: string; clientKey: string; kind: string; name: string; userIds: string[] }) => {
        calls.push(input);
        const restrictedUserIds = input.userIds.filter((u) => restricted.has(u));
        if (restrictedUserIds.length === 0) return { status: "skipped", projectId: null, restrictedUserIds: [], addedUserIds: [] };
        const key = `${input.companyId}|${input.clientKey}:${input.kind}`;
        let projectId = bindings.get(key);
        const isNew = !projectId;
        if (!projectId) {
          projectId = `client-project-${created.length + 1}`;
          created.push({ id: projectId, name: input.name });
          bindings.set(key, projectId);
        }
        const addedUserIds: string[] = [];
        for (const userId of restrictedUserIds) {
          if (grants.some((g) => g.projectId === projectId && g.userId === userId)) continue;
          grants.push({ projectId, userId });
          addedUserIds.push(userId);
        }
        return { status: isNew ? "created" : "resolved", projectId, restrictedUserIds, addedUserIds };
      },
    };
  }
  return { fake, ctx: fake.ctx, grants, created, calls };
}

const humanaut = { kind: "company" as const, id: "humanaut" };
const peetco = { kind: "company" as const, id: "peetco" };
const opts = { fallbackProjectId: SHARED, kind: "social", restricted: { namespace: NS, label: "Social" } };

describe("a client a restricted member manages (PAR-20351)", () => {
  it("gets its own plugin project, created and linked to the restricted member, instead of the shared project", async () => {
    const w = world();
    const choice = await resolveClientProjectId(w.ctx, "co-1", humanaut, opts);
    expect(choice).toEqual({ projectId: "client-project-1", source: "restricted-client", kind: "social", linked: [] });
    expect(w.created).toEqual([{ id: "client-project-1", name: "Humanaut · Social" }]);
    expect(w.grants).toContainEqual({ projectId: "client-project-1", userId: STEAN });
  });

  it("is idempotent: a second task creates nothing new", async () => {
    const w = world();
    await resolveClientProjectId(w.ctx, "co-1", humanaut, opts);
    const grantsAfterFirst = w.grants.length;
    const again = await resolveClientProjectId(w.ctx, "co-1", humanaut, opts);
    expect(again.projectId).toBe("client-project-1");
    expect(w.created).toHaveLength(1);
    expect(w.grants).toHaveLength(grantsAfterFirst);
  });

  it("never adds the person to the shared project", async () => {
    const w = world();
    await resolveClientProjectId(w.ctx, "co-1", humanaut, opts);
    expect(w.grants.filter((g) => g.projectId === SHARED)).toEqual([{ projectId: SHARED, userId: PEET }]);
  });

  it("leaves a client with no restricted manager on the shared project", async () => {
    const w = world();
    expect(await resolveClientProjectId(w.ctx, "co-1", peetco, opts)).toEqual({ projectId: SHARED, source: "fallback", kind: null, linked: [] });
    expect(w.created).toEqual([]);
  });

  it("keeps a client's linked CRM project and does not call the host", async () => {
    const w = world();
    await rememberClientProjects(w.ctx, "co-1", { clientKind: "company", clientRef: "humanaut", projects: [{ projectId: "p-humanaut-social", kind: "social" }], updatedAt: "2026-12-16T00:00:00.000Z" });
    (w.fake.ctx.projects as { get: unknown }).get = async () => ({ archivedAt: null });
    const choice = await resolveClientProjectId(w.ctx, "co-1", humanaut, opts);
    expect(choice.projectId).toBe("p-humanaut-social");
    expect(w.calls).toEqual([]);
  });

  it("changes nothing without the `restricted` option, and own work never asks", async () => {
    const w = world();
    expect((await resolveClientProjectId(w.ctx, "co-1", humanaut, { fallbackProjectId: SHARED, kind: "social" })).projectId).toBe(SHARED);
    expect((await resolveClientProjectId(w.ctx, "co-1", null, opts)).projectId).toBe(SHARED);
    expect(w.calls).toEqual([]);
  });

  it("falls back on an older host without the call, and on a host error", async () => {
    const old = world({ noEnsure: true });
    expect((await resolveClientProjectId(old.ctx, "co-1", humanaut, opts)).projectId).toBe(SHARED);
    const broken = world();
    (broken.ctx.projects as { clients: { ensure: unknown } }).clients.ensure = async () => {
      throw new Error("unknown method");
    };
    expect(await ensureRestrictedClientProject(broken.ctx, "co-1", humanaut, { namespace: NS, kind: "social", label: "Social" })).toBeNull();
    // A context with no projects client at all (some test hosts) never throws.
    const bare = world();
    (bare.ctx as { projects?: unknown }).projects = undefined;
    expect(await ensureRestrictedClientProject(bare.ctx, "co-1", humanaut, { namespace: NS, kind: "social", label: "Social" })).toBeNull();
  });

  it("reads the managers of a contact's companies", async () => {
    const w = world({ contacts: { solo: ["humanaut", "peetco"] } });
    expect((await crmManagerUserIdsOfScope(w.ctx, NS, "co-1", { kind: "contact", id: "solo" })).sort()).toEqual([PEET, STEAN].sort());
    expect(await crmManagerUserIdsOfScope(w.ctx, NS, "co-1", { kind: "contact", id: "nobody" })).toEqual([]);
  });
});
