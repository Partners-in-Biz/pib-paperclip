/** Video brand kits (PAR-10185): one per scope, assets checked for scope and kind, 8 KB cap, CRM prefill, parallel saves. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEntityRecord } from "@paperclipai/plugin-sdk";
import { brandKitOf, type BrandKitResult } from "@partnersinbiz/pib-plugin-kit";
import { STUDIO_TOOLS } from "../src/tools.js";
import { getVideoBrandKit, MAX_KIT_BYTES, saveVideoBrandKit, VIDEO_BRAND_KIT_ENTITY } from "../src/video-edit/brand-kits.js";
import { runVideoEditTool } from "../src/video-edit/tools.js";
import type { ResolvedScope } from "../src/scope.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const A: ResolvedScope = { scope: { kind: "company", id: "client-a" }, client: { kind: "company", id: "client-a", name: "Acme" } as never };
const B: ResolvedScope = { scope: { kind: "contact", id: "client-b" }, client: { kind: "contact", id: "client-b", name: "Bea" } as never };
const OWN: ResolvedScope = { scope: null, client: null };
const who = { userId: "u1" };

/**
 * Like the host (server plugin-registry.ts): the worker's upsert carries no company id, the lookup and list match on
 * entity type and external id only, and a second insert of one key fails on the unique index. Select and insert are
 * separate awaits, so two saves really interleave.
 */
function hostLikeEntities() {
  const rows: PluginEntityRecord[] = [];
  const tick = () => new Promise((r) => setTimeout(r, 1));
  return {
    rows,
    async list(q: { entityType?: string; externalId?: string }) {
      await tick();
      return rows.filter((r) => (!q.entityType || r.entityType === q.entityType) && (!q.externalId || r.externalId === q.externalId)).map((r) => structuredClone(r));
    },
    async upsert(input: Omit<PluginEntityRecord, "id" | "createdAt" | "updatedAt" | "title" | "status" | "scopeId" | "externalId"> & { scopeId?: string; externalId?: string; title?: string }) {
      const existing = rows.find((r) => r.entityType === input.entityType && r.externalId === (input.externalId ?? ""));
      await tick();
      const now = new Date().toISOString();
      if (existing) return Object.assign(existing, { ...input, updatedAt: now });
      if (rows.some((r) => r.entityType === input.entityType && r.externalId === input.externalId)) throw new Error("duplicate key value violates unique constraint");
      const row = { id: `e${rows.length + 1}`, title: null, status: null, scopeId: null, externalId: null, createdAt: now, updatedAt: now, ...input } as PluginEntityRecord;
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
    // The kit's client-project links (pib-kit state): project proj-a belongs to client A.
    state: { get: async (key: { stateKey: string }) => (key.stateKey === "client-projects:company:client-a" ? { projects: [{ projectId: "proj-a" }] } : null), set: async () => undefined, delete: async () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    projects: { get: async () => null },
  } as unknown as PluginContext;
});

async function addAsset(id: string, companyId: string, where: ResolvedScope, kind: string, versions = 1) {
  const ns = pg.db.namespace;
  await pg.db.execute(
    `INSERT INTO ${ns}.assets (id, company_id, client_kind, client_ref, name, kind, source, current_version) VALUES ($1, $2, $3, $4, $5, $6, 'upload', $7)`,
    [id, companyId, where.scope?.kind ?? null, where.scope?.id ?? null, id, kind, versions],
  );
  for (let v = 1; v <= versions; v++) {
    await pg.db.execute(`INSERT INTO ${ns}.asset_versions (asset_id, version, company_id, r2_key, mime, bytes, sha256) VALUES ($1, $2, $3, $4, 'image/png', 10, 'x')`, [id, v, companyId, `studio/${companyId}/${id}/v${v}`]);
  }
}

const crmDown = async (): Promise<BrandKitResult> => ({ status: "no_ack", requestId: "r" });
const crmOf = (client: { kind: "company" | "contact"; ref: string }, fields: Record<string, unknown>) => async (): Promise<BrandKitResult> => ({ status: "read", requestId: "r", client, kit: brandKitOf(fields), empty: false });

describe.skipIf(!available)("video brand kits", () => {
  it("two scopes: A's kit is never returned for B, and saving B never touches A", async () => {
    await saveVideoBrandKit(ctx, CO, A, { name: "Acme", handle: "@acme", colors: { primary: "#AA0000" } }, who);
    const before = structuredClone(entities.rows);
    const forB = await getVideoBrandKit(ctx, CO, B, crmDown);
    expect(forB.stored).toBeNull();
    expect(JSON.stringify(forB)).not.toContain("acme");
    await saveVideoBrandKit(ctx, CO, B, { handle: "@bea" }, who);
    expect(entities.rows.find((r) => r.externalId === `${CO}/company:client-a`)!.data).toEqual(before[0]!.data);
    expect((await getVideoBrandKit(ctx, CO, A, crmDown)).stored).toMatchObject({ handle: "@acme", colors: { primary: "#aa0000" } });
    expect((await getVideoBrandKit(ctx, CO, B, crmDown)).stored).toMatchObject({ handle: "@bea" });
    // Own work and another company's own work are separate scopes too, though the host doesn't key rows by company.
    await saveVideoBrandKit(ctx, CO, OWN, { handle: "@us" }, who);
    expect((await getVideoBrandKit(ctx, OTHER, OWN)).stored).toBeNull();
    expect(entities.rows.every((r) => r.entityType === VIDEO_BRAND_KIT_ENTITY && r.scopeKind === "company" && r.scopeId === CO)).toBe(true);
    await saveVideoBrandKit(ctx, OTHER, OWN, { handle: "@them" }, who);
    expect((await getVideoBrandKit(ctx, CO, OWN)).stored?.handle).toBe("@us");
    expect((await getVideoBrandKit(ctx, OTHER, OWN)).stored?.handle).toBe("@them");
  });

  it("a row that names another company or scope is ignored on read", async () => {
    await saveVideoBrandKit(ctx, CO, A, { handle: "@acme" }, who);
    entities.rows[0]!.data = { ...entities.rows[0]!.data, scope: "contact:client-b" };
    expect((await getVideoBrandKit(ctx, CO, A, crmDown)).stored).toBeNull();
  });

  it("checks each asset's scope and kind on save, and pins its version", async () => {
    await addAsset("logo-a", CO, A, "image", 2);
    await addAsset("logo-b", CO, B, "image");
    await addAsset("clip-a", CO, A, "video");
    await addAsset("logo-other-co", OTHER, A, "image");
    await expect(saveVideoBrandKit(ctx, CO, A, { logo: { assetId: "logo-b" } }, who)).rejects.toMatchObject({ code: "wrong_client" });
    await expect(saveVideoBrandKit(ctx, CO, OWN, { logo: { assetId: "logo-a" } }, who)).rejects.toMatchObject({ code: "wrong_client" });
    await expect(saveVideoBrandKit(ctx, CO, A, { logo: { assetId: "logo-other-co" } }, who)).rejects.toMatchObject({ code: "unknown_asset" });
    await expect(saveVideoBrandKit(ctx, CO, A, { logo: { assetId: "clip-a" } }, who)).rejects.toMatchObject({ code: "wrong_kind" });
    await expect(saveVideoBrandKit(ctx, CO, A, { outro: { assetId: "logo-a" } }, who)).rejects.toMatchObject({ code: "wrong_kind" });
    await expect(saveVideoBrandKit(ctx, CO, A, { logo: { assetId: "logo-a", version: 3 } }, who)).rejects.toMatchObject({ code: "unknown_asset" });
    expect(entities.rows).toHaveLength(0);
    const saved = await saveVideoBrandKit(ctx, CO, A, { logo: { assetId: "logo-a" }, outro: { assetId: "clip-a" }, logoCorner: "top-right" }, who);
    expect(saved.kit.logo).toEqual({ assetId: "logo-a", version: 2 });
    expect(saved.kit.outro).toEqual({ assetId: "clip-a", version: 1 });
  });

  it("refuses unknown fields, bad values and a kit over 8 KB", async () => {
    await expect(saveVideoBrandKit(ctx, CO, A, { name: "x".repeat(MAX_KIT_BYTES) }, who)).rejects.toMatchObject({ code: "brand_kit_too_large" });
    await expect(saveVideoBrandKit(ctx, CO, A, { logoUrl: "https://x" }, who)).rejects.toMatchObject({ code: "bad_brand_kit" });
    await expect(saveVideoBrandKit(ctx, CO, A, { font: "Comic Sans" }, who)).rejects.toMatchObject({ code: "bad_brand_kit" });
    await expect(saveVideoBrandKit(ctx, CO, A, { colors: { primary: "red" } }, who)).rejects.toMatchObject({ code: "bad_brand_kit" });
    await expect(saveVideoBrandKit(ctx, CO, A, { look: "../../etc" }, who)).rejects.toMatchObject({ code: "bad_brand_kit" });
    await expect(saveVideoBrandKit(ctx, CO, A, { cta: "a\nb" }, who)).rejects.toMatchObject({ code: "bad_brand_kit" });
    expect(entities.rows).toHaveLength(0);
  });

  it("fills empty fields from the CRM on read only; a CRM that is down leaves the stored kit as saved", async () => {
    await saveVideoBrandKit(ctx, CO, A, { colors: { primary: "#112233" } }, who);
    const stored = structuredClone(entities.rows[0]!.data);
    const read = await getVideoBrandKit(ctx, CO, A, crmOf({ kind: "company", ref: "client-a" }, { primaryColor: "#ffffff", secondaryColor: "#00FF00", fonts: ["Lora"] }));
    expect(read).toMatchObject({ crm: "read", kit: { name: "Acme", font: "serif", colors: { primary: "#112233", secondary: "#00ff00" } } });
    expect(read.prefilled.sort()).toEqual(["colors.secondary", "font", "name"]);
    const down = await getVideoBrandKit(ctx, CO, A, crmDown);
    expect(down).toMatchObject({ crm: "unavailable", stored: { colors: { primary: "#112233", secondary: null }, font: null } });
    expect(entities.rows[0]!.data).toEqual(stored);
  });

  it("two parallel first saves for different scopes both persist, and for one scope keep one row", async () => {
    await Promise.all([saveVideoBrandKit(ctx, CO, A, { handle: "@acme" }, who), saveVideoBrandKit(ctx, CO, B, { handle: "@bea" }, who)]);
    expect((await getVideoBrandKit(ctx, CO, A, crmDown)).stored?.handle).toBe("@acme");
    expect((await getVideoBrandKit(ctx, CO, B, crmDown)).stored?.handle).toBe("@bea");
    await Promise.all([saveVideoBrandKit(ctx, CO, OWN, { handle: "@one" }, who), saveVideoBrandKit(ctx, CO, OWN, { handle: "@two" }, who)]);
    expect(entities.rows.filter((r) => r.externalId === `${CO}/own`)).toHaveLength(1);
  });

  it("the video-edit-brand-kit tool gets and saves own work's kit", async () => {
    const run = { companyId: CO, agentId: "agent-1" };
    await runVideoEditTool(ctx, "video-edit-brand-kit", { action: "save", kit: { cta: "Book now" } }, run, { projectId: null });
    expect(await runVideoEditTool(ctx, "video-edit-brand-kit", {}, run, { projectId: null })).toMatchObject({ scope: "own", crm: "none", stored: { cta: "Book now" } });
    expect(entities.rows[0]!.data.updatedBy).toBe("agent:agent-1");
    await expect(runVideoEditTool(ctx, "video-edit-brand-kit", { action: "list" }, run, { projectId: null })).rejects.toMatchObject({ code: "bad_brand_kit" });
  });
});

describe.skipIf(!available)("video-edit-brand-kit tool on a client's project", () => {
  const run = { companyId: CO, agentId: "agent-1" };
  const work = { projectId: "proj-a" };
  beforeEach(async () => {
    const ns = pg.db.namespace;
    await pg.db.execute(`INSERT INTO ${ns}.crm_companies (id, company_id, name, updated_at) VALUES ('client-a', $1, 'Acme', now())`, [CO]);
    await pg.db.execute(`INSERT INTO ${ns}.crm_contacts (id, company_id, name, updated_at) VALUES ('client-b', $1, 'Bea', now())`, [CO]);
  });

  it("with no client, get and save use the project's client's kit", async () => {
    const deps = { brandKit: crmDown };
    await runVideoEditTool(ctx, "video-edit-brand-kit", { action: "save", kit: { handle: "@acme" } }, run, work, deps);
    expect(entities.rows.map((r) => r.externalId)).toEqual([`${CO}/company:client-a`]);
    expect(await runVideoEditTool(ctx, "video-edit-brand-kit", {}, run, work, deps)).toMatchObject({ scope: "company:client-a", stored: { handle: "@acme" } });
  });

  it("naming another client is refused with wrong_client and writes nothing", async () => {
    for (const params of [{ client: "contact:client-b" }, { action: "save", client: "contact:client-b", kit: { handle: "@bea" } }]) {
      await expect(runVideoEditTool(ctx, "video-edit-brand-kit", params, run, work, { brandKit: crmDown })).rejects.toMatchObject({ code: "wrong_client" });
    }
    expect(entities.rows).toHaveLength(0);
  });
});

describe("video-edit-brand-kit declaration", () => {
  it("is strict and takes no company or spending fields", () => {
    const tool = STUDIO_TOOLS.find((t) => t.name === "video-edit-brand-kit")!;
    const s = tool.parametersSchema as { additionalProperties: boolean; required: string[]; properties: Record<string, unknown> };
    expect(s.additionalProperties).toBe(false);
    expect(s.required).toEqual([]);
    expect(Object.keys(s.properties).sort()).toEqual(["action", "client", "issueId", "kit"]);
  });
});
