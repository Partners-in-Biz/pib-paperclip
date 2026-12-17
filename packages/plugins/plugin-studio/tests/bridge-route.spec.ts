/**
 * Studio's bridge route (PAR-20678, plan PAR-20665 (b)): Books' page reads Studio's library for one person.
 *
 * A two-plugin event bus stamps every emit `plugin.<emitter>.<name>` as the host does, so the kit helpers Books calls
 * meet the real route. The database parts are an in-memory asset table; the person, role, restriction and scope
 * rules are the route's own. Cases: viewer, restricted member on client scope and on own work, missing or bad
 * restriction, empty userId, no membership, local board, wrong client on list, urls and link, typed failures, exact
 * event names and allowlisted callers only.
 */
import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  requestStudioAssets,
  requestStudioAssetUrls,
  requestStudioLink,
  requestStudioModels,
  STUDIO_PLUGIN_ID,
  type StudioBridgeTarget,
} from "@partnersinbiz/pib-plugin-kit";
import { bridgeOpOf, personFromBridge, registerStudioBridge, type BridgeDeps } from "../src/bridge-route.js";
import { LINK_TARGETS, type AssetRow } from "../src/assets.js";
import { StudioError } from "../src/errors.js";

const CO = "co-bridge";
const BOOKS = "partnersinbiz.books";
const ACME = { kind: "company" as const, ref: "acme" };

type Member = { principalType: "user"; principalId: string; status: string; membershipRole: string };
const MEMBERS: Member[] = [
  { principalType: "user", principalId: "owner", status: "active", membershipRole: "owner" },
  { principalType: "user", principalId: "member", status: "active", membershipRole: "member" },
  { principalType: "user", principalId: "viewer", status: "active", membershipRole: "viewer" },
  { principalType: "user", principalId: "gone", status: "removed", membershipRole: "member" },
];

const row = (id: string, client: { kind: string; ref: string } | null, name = id): AssetRow => ({
  id, company_id: CO, client_kind: client?.kind ?? null, client_ref: client?.ref ?? null, client_name: null, project_id: null, name, kind: "image",
  alt_text: null, status: "draft", source: "generated", generation_id: null, current_version: 1, created_at: null, r2_key: `studio/${CO}/${id}.png`, mime: "image/png", bytes: 1,
});

/** Two plugins on one bus, stamped like the host's plugin-event-bus (emitter id in the name, company set by the host). */
function world(opts: { members?: Member[] } = {}) {
  const subs: Array<{ pattern: string; handler: (e: PluginEvent) => Promise<void> }> = [];
  const match = (type: string, pattern: string) => pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1)));
  const emitted: string[] = [];
  const ctxFor = (pluginId: string, extra: Record<string, unknown> = {}) =>
    ({
      events: {
        on: (pattern: string, handler: (e: PluginEvent) => Promise<void>) => void subs.push({ pattern, handler }),
        emit: async (name: string, companyId: string, payload: unknown) => {
          const eventType = `plugin.${pluginId}.${name}`;
          emitted.push(eventType);
          const event = { eventId: "e", eventType, occurredAt: "", companyId, payload } as PluginEvent;
          await Promise.all(subs.filter((s) => match(eventType, s.pattern)).map((s) => s.handler(event)));
        },
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...extra,
    }) as unknown as PluginContext;

  const assets = new Map<string, AssetRow>([
    ["own1", row("own1", null, "Own cover")],
    ["acme1", row("acme1", ACME, "Acme cover")],
    ["acme2", row("acme2", ACME, "Acme headshot")],
    ["globex1", row("globex1", { kind: "company", ref: "globex" }, "Globex cover")],
  ]);
  const links: Array<{ asset_id: string; target_type: string; target_id: string }> = [{ asset_id: "acme1", target_type: "book", target_id: "b1" }];
  const listCalls: unknown[] = [];
  const deps: BridgeDeps = {
    memberRole: async (_ctx, _co, actor) => {
      if (actor.userId === "local-board") return "owner";
      const m = (opts.members ?? MEMBERS).find((x) => x.principalId === actor.userId && x.status === "active");
      return m ? m.membershipRole : null;
    },
    listAssets: async (_ctx, _co, f) => {
      listCalls.push(f);
      return [...assets.values()]
        .filter((a) => (f.scope ? a.client_kind === f.scope.kind && a.client_ref === f.scope.id : a.client_ref === null))
        .filter((a) => !f.search || a.name.toLowerCase().includes(f.search.toLowerCase()))
        .filter((a) => !f.targetType || links.some((l) => l.asset_id === a.id && l.target_type === f.targetType && l.target_id === f.targetId))
        .slice(0, f.limit);
    },
    getAssetRow: async (_ctx, _co, id) => {
      const a = assets.get(id);
      if (!a) throw new StudioError(`Asset ${id} was not found in this company.`, "unknown_asset");
      return a;
    },
    signUrls: async (_ctx, _co, ids) => ({ urls: Object.fromEntries(ids.map((id) => [id, `https://r2.test/${id}?X-Amz-Expires=300`])), failed: [] }),
    linkedTargets: async (_ctx, _co, ids) => links.filter((l) => ids.includes(l.asset_id)),
    addLink: async (_ctx, _co, assetId, type, targetId) => void links.push({ asset_id: assetId, target_type: type, target_id: targetId }),
    imageModels: async () => [{ id: "soul", label: "Soul v2 (image)", ratios: ["1:1"], resolutions: ["1k"], maxRefs: 0 }],
    // Spend runs against real Postgres in bridge-generate.pg.spec.ts.
    estimate: async () => ({ model: "soul", creditsTotal: 1 }),
    generate: async () => ({ groupId: "g", generationIds: ["g1"] }),
    replay: async () => null,
  };
  const studio = ctxFor(STUDIO_PLUGIN_ID);
  registerStudioBridge(studio, deps);
  const books = ctxFor(BOOKS);
  return { books, studio, deps, links, listCalls, emitted, ctxFor };
}

const as = (userId: string, restriction: StudioBridgeTarget["restriction"] = "unrestricted", client: StudioBridgeTarget["client"] = ACME): StudioBridgeTarget => ({
  companyId: CO, userId, restriction, client, timeoutMs: 200,
});

describe("the person (personFromBridge)", () => {
  const ctx = {} as PluginContext;
  const deps = { memberRole: async (_c: PluginContext, _co: string, a: { userId: string }) => (a.userId === "local-board" ? "owner" : a.userId === "member" ? "member" : null) };

  it("refuses an empty userId and any restriction other than restricted/unrestricted with restriction_unknown", async () => {
    for (const payload of [{ userId: "", restriction: "unrestricted" }, { userId: "  ", restriction: "restricted" }, { userId: "member" }, { userId: "member", restriction: "unavailable" }, { userId: "member", restriction: true }]) {
      await expect(personFromBridge(ctx, CO, payload, deps)).rejects.toMatchObject({ reason: "restriction_unknown" });
    }
  });

  it("no active membership is forbidden; a member gets the page's shape; the local board is an owner", async () => {
    await expect(personFromBridge(ctx, CO, { userId: "stranger", restriction: "unrestricted" }, deps)).rejects.toMatchObject({ reason: "forbidden" });
    expect(await personFromBridge(ctx, CO, { userId: "member", restriction: "restricted" }, deps)).toEqual({ companyId: CO, role: "member", userId: "member", restriction: "restricted" });
    expect(await personFromBridge(ctx, CO, { userId: "local-board", restriction: "unrestricted" }, deps)).toMatchObject({ role: "owner", userId: "local-board" });
  });
});

describe("event names", () => {
  it("only exact request names after an allowlisted caller's prefix", () => {
    expect(bridgeOpOf("plugin.partnersinbiz.books.studio.assets-requested", BOOKS)).toBe("assets");
    expect(bridgeOpOf("plugin.partnersinbiz.books.studio.asset-urls-requested", BOOKS)).toBe("asset-urls");
    expect(bridgeOpOf("plugin.partnersinbiz.books.studio.assets-requested.x", BOOKS)).toBeNull();
    expect(bridgeOpOf("plugin.partnersinbiz.books.studio.generate-requested", BOOKS)).toBe("generate");
    expect(bridgeOpOf("plugin.partnersinbiz.books.studio.estimate-requested", BOOKS)).toBe("estimate");
    expect(bridgeOpOf("plugin.partnersinbiz.books.studio.delete-requested", BOOKS)).toBeNull();
    expect(bridgeOpOf("plugin.partnersinbiz.social.studio.assets-requested", BOOKS)).toBeNull();
  });

  it("subscribes to plugin.partnersinbiz.books.studio.* only; another plugin's request gets no reply", async () => {
    const w = world();
    const social = w.ctxFor("partnersinbiz.social");
    expect(await requestStudioModels(social, as("owner"))).toMatchObject({ status: "no_ack" });
    expect(w.emitted.filter((e) => e.startsWith(`plugin.${STUDIO_PLUGIN_ID}.`))).toEqual([]);
  });

  it("pen_name is a link target", () => expect(LINK_TARGETS).toContain("pen_name"));
});

describe("assets", () => {
  it("lists the client's library with 300 s links and Books links, filtered by kind, search and target", async () => {
    const w = world();
    const all = await requestStudioAssets(w.books, as("member"));
    expect(all).toMatchObject({ status: "answered" });
    const data = (all as { data: { assets: Array<{ id: string; thumbUrl: string; linked: unknown[] }> } }).data;
    expect(data.assets.map((a) => a.id).sort()).toEqual(["acme1", "acme2"]);
    expect(data.assets.find((a) => a.id === "acme1")).toMatchObject({ thumbUrl: expect.stringContaining("X-Amz-Expires=300"), linked: [{ type: "book", id: "b1" }] });

    const linked = await requestStudioAssets(w.books, { ...as("member"), query: { target: { type: "book", id: "b1" }, search: "COVER", kind: "image" } });
    expect((linked as { data: { assets: Array<{ id: string }> } }).data.assets.map((a) => a.id)).toEqual(["acme1"]);
    expect(w.listCalls.at(-1)).toMatchObject({ scope: { kind: "company", id: "acme" }, kind: "image", search: "COVER", targetType: "book", targetId: "b1", limit: 48 });
  });

  it("own work lists own files only", async () => {
    const w = world();
    const out = await requestStudioAssets(w.books, as("member", "unrestricted", null));
    expect((out as { data: { assets: Array<{ id: string }> } }).data.assets.map((a) => a.id)).toEqual(["own1"]);
  });

  it("a restricted member gets no client media, but his own work", async () => {
    const w = world();
    expect(await requestStudioAssets(w.books, as("member", "restricted"))).toMatchObject({ status: "failed", reason: "restricted" });
    expect(w.listCalls).toHaveLength(0);
    const own = await requestStudioAssets(w.books, as("member", "restricted", null));
    expect((own as { data: { assets: Array<{ id: string }> } }).data.assets.map((a) => a.id)).toEqual(["own1"]);
  });

  it("a viewer may read; a stranger and a removed member are forbidden", async () => {
    const w = world();
    expect(await requestStudioAssets(w.books, as("viewer"))).toMatchObject({ status: "answered" });
    expect(await requestStudioAssets(w.books, as("stranger"))).toMatchObject({ status: "failed", reason: "forbidden" });
    expect(await requestStudioAssets(w.books, as("gone"))).toMatchObject({ status: "failed", reason: "forbidden" });
  });

  it("the local board reads as an owner, as on the page", async () => {
    const w = world();
    expect(await requestStudioAssets(w.books, as("local-board"))).toMatchObject({ status: "answered" });
  });

  it("a payload naming another company than the host-set one is refused", async () => {
    const w = world();
    const replies: unknown[] = [];
    w.studio.events.on(`plugin.${STUDIO_PLUGIN_ID}.studio.models.failed` as never, async (e: PluginEvent) => void replies.push(e.payload));
    await w.books.events.emit("studio.models-requested" as never, CO, { requestId: "abcdef123456", companyId: "co-other", userId: "owner", restriction: "unrestricted", client: null });
    expect(replies).toEqual([expect.objectContaining({ requestId: "abcdef123456", reason: "forbidden" })]);
  });
});

describe("asset-urls", () => {
  it("signs in-scope ids; wrong-client and unknown ids come back with a reason", async () => {
    const w = world();
    const out = await requestStudioAssetUrls(w.books, { ...as("member"), assetIds: ["acme1", "globex1", "own1", "nope"] });
    expect(out).toMatchObject({ status: "answered" });
    const data = (out as { data: { urls: Record<string, string>; refused: Array<{ id: string; reason: string }> } }).data;
    expect(Object.keys(data.urls)).toEqual(["acme1"]);
    expect(data.refused).toEqual([{ id: "globex1", reason: "wrong_client" }, { id: "own1", reason: "wrong_client" }, { id: "nope", reason: "not_found" }]);
  });

  it("a restricted member on client scope gets nothing signed", async () => {
    const w = world();
    const sign = vi.spyOn(w.deps, "signUrls");
    expect(await requestStudioAssetUrls(w.books, { ...as("member", "restricted"), assetIds: ["acme1"] })).toMatchObject({ status: "failed", reason: "restricted" });
    expect(sign).not.toHaveBeenCalled();
  });
});

describe("link", () => {
  it("writes asset_links after the scope check", async () => {
    const w = world();
    expect(await requestStudioLink(w.books, { ...as("member"), assetId: "acme2", target: { type: "pen_name", id: "pn_1" } })).toMatchObject({ status: "answered", data: { assetId: "acme2", targetType: "pen_name", targetId: "pn_1" } });
    expect(w.links).toContainEqual({ asset_id: "acme2", target_type: "pen_name", target_id: "pn_1" });
  });

  it("refuses a wrong-client asset, an unknown asset, a viewer and a restricted member, writing nothing", async () => {
    const w = world();
    const before = w.links.length;
    expect(await requestStudioLink(w.books, { ...as("member"), assetId: "globex1", target: { type: "book", id: "b1" } })).toMatchObject({ status: "failed", reason: "wrong_client" });
    expect(await requestStudioLink(w.books, { ...as("member"), assetId: "own1", target: { type: "book", id: "b1" } })).toMatchObject({ status: "failed", reason: "wrong_client" });
    expect(await requestStudioLink(w.books, { ...as("member"), assetId: "nope", target: { type: "book", id: "b1" } })).toMatchObject({ status: "failed", reason: "not_found" });
    expect(await requestStudioLink(w.books, { ...as("viewer"), assetId: "acme1", target: { type: "book", id: "b1" } })).toMatchObject({ status: "failed", reason: "viewer" });
    expect(await requestStudioLink(w.books, { ...as("member", "restricted"), assetId: "acme1", target: { type: "book", id: "b2" } })).toMatchObject({ status: "failed", reason: "restricted" });
    expect(w.links).toHaveLength(before);
  });
});

describe("models", () => {
  it("returns Studio's image models", async () => {
    const w = world();
    expect(await requestStudioModels(w.books, as("viewer", "unrestricted", null))).toMatchObject({ status: "answered", data: { models: [{ id: "soul", label: "Soul v2 (image)" }] } });
  });
});

describe("typed failures", () => {
  it("a database fault is `failed` with a safe hint, and is logged", async () => {
    const w = world();
    w.deps.listAssets = async () => {
      throw new Error("connection refused at 10.0.0.5");
    };
    const out = await requestStudioAssets(w.books, as("member"));
    expect(out).toMatchObject({ status: "failed", reason: "failed" });
    expect(JSON.stringify(out)).not.toContain("10.0.0.5");
    expect(w.studio.logger.warn).toHaveBeenCalled();
  });
});
