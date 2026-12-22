/** Edit template save through the store (PAR-10187): scope stored, other client refused, caps, parallel saves. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEntityRecord } from "@paperclipai/plugin-sdk";
import { STUDIO_TOOLS } from "../src/tools.js";
import { EDIT_TEMPLATE_ENTITY, MAX_ACTIVE_TEMPLATES, MAX_TEMPLATE_NAME, saveEditTemplateAction } from "../src/video-edit/edit-templates.js";
import { createVideoEdit } from "../src/video-edit/store.js";
import { runVideoEditTool } from "../src/video-edit/tools.js";
import type { ResolvedScope } from "../src/scope.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const A: ResolvedScope = { scope: { kind: "company", id: "client-a" }, client: null };
const B: ResolvedScope = { scope: { kind: "contact", id: "client-b" }, client: null };
const who = { userId: "u1" };

/**
 * Like the host (server plugin-registry.ts): list matches entity type and external id only (never company), pages by
 * limit/offset; upsert is keyed by type and external id. Each call awaits, so parallel saves really interleave.
 */
function hostLikeEntities() {
  const rows: PluginEntityRecord[] = [];
  const tick = () => new Promise((r) => setTimeout(r, 1));
  return {
    rows,
    async list(q: { entityType?: string; externalId?: string; limit?: number; offset?: number }) {
      await tick();
      const hit = rows.filter((r) => (!q.entityType || r.entityType === q.entityType) && (!q.externalId || r.externalId === q.externalId));
      return hit.slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 100)).map((r) => structuredClone(r));
    },
    async upsert(input: Record<string, unknown>) {
      await tick();
      const existing = rows.find((r) => r.entityType === input.entityType && r.externalId === input.externalId);
      if (existing) return Object.assign(existing, input);
      const row = { id: `e${rows.length + 1}`, title: null, status: null, createdAt: "", updatedAt: "", ...input } as unknown as PluginEntityRecord;
      rows.push(row);
      return row;
    },
  };
}

const available = await embeddedAvailable();
let pg: Pg;
let ctx: PluginContext;
let entities: ReturnType<typeof hostLikeEntities>;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  entities = hostLikeEntities();
  ctx = {
    db: pg.db,
    entities,
    events: { on: vi.fn(), emit: vi.fn() },
    state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    projects: { get: async () => null },
  } as unknown as PluginContext;
  const ns = pg.db.namespace;
  await pg.db.execute(`INSERT INTO ${ns}.crm_companies (id, company_id, name, updated_at) VALUES ('client-a', $1, 'Acme', now())`, [CO]);
  await pg.db.execute(`INSERT INTO ${ns}.crm_contacts (id, company_id, name, updated_at) VALUES ('client-b', $1, 'Bea', now())`, [CO]);
  for (const [id, where] of [["clip-a", A], ["clip-b", B], ["clip-own", { scope: null, client: null }]] as const) {
    await pg.db.execute(`INSERT INTO ${ns}.assets (id, company_id, client_kind, client_ref, name, kind, source, current_version) VALUES ($1, $2, $3, $4, $1, 'video', 'upload', 1)`, [id, CO, where.scope?.kind ?? null, where.scope?.id ?? null]);
    await pg.db.execute(`INSERT INTO ${ns}.asset_versions (asset_id, version, company_id, r2_key, mime, bytes, sha256) VALUES ($1, 1, $2, $3, 'video/mp4', 10, 'x')`, [id, CO, `studio/${CO}/${id}/v1`]);
  }
});

const editFor = (client: string | undefined, assetId: string) =>
  createVideoEdit(ctx, CO, { title: "Acme spring sale", ...(client ? { client } : {}), doc: { tracks: [
    { id: "v", kind: "video", clips: [{ id: "c1", assetId, version: 1, in: 0, out: 3 }] },
    { id: "x", kind: "text", clips: [{ id: "t1", start: 0, text: "Acme 50% off", duration: 2 }] },
  ] } }, who);
const save = (params: Record<string, unknown>, companyId = CO) => saveEditTemplateAction(ctx, companyId, params, who);
/** A stored template row for the cap tests, of `companyId`, without going through an edit. */
const seed = (companyId: string, n: number, status = "active") => {
  for (let i = 0; i < n; i++) entities.rows.push({ id: `s${entities.rows.length}`, entityType: EDIT_TEMPLATE_ENTITY, scopeKind: "company", scopeId: companyId, externalId: `${companyId}/seed-${status}-${i}`, title: "x", status, data: { companyId }, createdAt: "", updatedAt: "" } as unknown as PluginEntityRecord);
};

describe.skipIf(!available)("video-edit-template-save", () => {
  it("stores the scope (the edit's by default, or own) and a doc with no asset id or text", async () => {
    const edit = await editFor("company:client-a", "clip-a");
    const asClient = await save({ editId: edit.id, name: "Sale promo" });
    const asOwn = await save({ editId: edit.id, name: "Sale promo (own)", scope: "own" });
    expect(asClient.template).toMatchObject({ name: "Sale promo", scope: "company:client-a", placeholders: 1, slots: [{ slot: 1, accepts: "visual", uses: 1 }] });
    expect(asOwn.template.scope).toBe("own");
    expect(entities.rows.map((r) => [r.entityType, r.scopeKind, r.scopeId, r.status, r.externalId])).toEqual([
      [EDIT_TEMPLATE_ENTITY, "company", CO, "active", `${CO}/${asClient.template.id}`],
      [EDIT_TEMPLATE_ENTITY, "company", CO, "active", `${CO}/${asOwn.template.id}`],
    ]);
    expect(entities.rows[0]!.data).toMatchObject({ v: 1, companyId: CO, scope: "company:client-a", createdBy: "user:u1" });
    const stored = JSON.stringify(entities.rows.map((r) => r.data));
    for (const leak of ["clip-a", "Acme", "50% off"]) expect(stored).not.toContain(leak);
    const own = await editFor(undefined, "clip-own");
    expect((await save({ editId: own.id, name: "Own" })).template.scope).toBe("own");
  });

  it("refuses another client's scope, a client scope on own work, and bad names, before writing", async () => {
    const editB = await editFor("contact:client-b", "clip-b");
    const own = await editFor(undefined, "clip-own");
    await expect(save({ editId: editB.id, name: "x", scope: "company:client-a" })).rejects.toMatchObject({ code: "wrong_client" });
    await expect(save({ editId: own.id, name: "x", scope: "contact:client-b" })).rejects.toMatchObject({ code: "wrong_client" });
    await expect(save({ editId: editB.id, name: "  " })).rejects.toMatchObject({ code: "bad_template" });
    await expect(save({ editId: editB.id, name: "a\nb" })).rejects.toMatchObject({ code: "bad_template" });
    await expect(save({ editId: editB.id, name: "x".repeat(MAX_TEMPLATE_NAME + 1) })).rejects.toThrow(/at most/);
    // Another company can't name this company's edit.
    await expect(save({ editId: editB.id, name: "x" }, OTHER)).rejects.toThrow();
    expect(entities.rows).toHaveLength(0);
  });

  it(`caps active templates at ${MAX_ACTIVE_TEMPLATES} per company, counting every page and only this company's active rows`, async () => {
    const edit = await editFor("company:client-a", "clip-a");
    seed(OTHER, 120); // another company's rows come first in the host's list and span pages
    seed(CO, 5, "archived");
    seed(CO, MAX_ACTIVE_TEMPLATES - 1);
    await save({ editId: edit.id, name: "The 50th" });
    await expect(save({ editId: edit.id, name: "The 51st" })).rejects.toMatchObject({ code: "template_limit" });
    expect(entities.rows.filter((r) => r.scopeId === CO && r.status === "active")).toHaveLength(MAX_ACTIVE_TEMPLATES);
  });

  it("two parallel saves of one edit both persist, as separate templates", async () => {
    const edit = await editFor("company:client-a", "clip-a");
    const [one, two] = await Promise.all([save({ editId: edit.id, name: "One" }), save({ editId: edit.id, name: "Two" })]);
    expect(one.template.id).not.toBe(two.template.id);
    expect(entities.rows.map((r) => (r.data as { name: string }).name).sort()).toEqual(["One", "Two"]);
  });

  it("is a declared agent tool that routes to the save", async () => {
    expect(STUDIO_TOOLS.find((t) => t.name === "video-edit-template-save")?.parametersSchema).toMatchObject({ required: ["editId", "name"] });
    const edit = await editFor("company:client-a", "clip-a");
    const out = (await runVideoEditTool(ctx, "video-edit-template-save", { editId: edit.id, name: "Via tool" }, { companyId: CO, agentId: "agent-1" }, { projectId: null })) as { template: { scope: string } };
    expect(out.template.scope).toBe("company:client-a");
    expect(entities.rows[0]!.data).toMatchObject({ createdBy: "agent:agent-1" });
  });
});
