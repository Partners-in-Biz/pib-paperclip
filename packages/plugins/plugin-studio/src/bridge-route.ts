/**
 * The Studio side of the bridge (PAR-20665 plan (b), PAR-20678): Books' page reads Studio's library for one person.
 *
 * Only an allowlisted caller is heard: the host stamps every plugin event `plugin.<emitter>.<name>`, so a
 * `plugin.partnersinbiz.books.studio.*` event came from Books. Each request names its op by exact name; anything else
 * is ignored. The company is the host-set one on the event. The person is the one the caller proved from its own host
 * context; Studio re-checks the role (`memberRole`, the local board is an owner as on the page) and applies the page's
 * restricted-member rule: a restricted member gets no client media. The client is the caller's row's; an asset of
 * any other scope is `wrong_client`. Reads, link and models spend nothing.
 *
 * Estimate and generate (PAR-20679) run the page's own path (`pageRequest`, `estimateGeneration`, `requestGeneration`:
 * the same models, caps, ledger and restricted-member rule) with actor `{userId, issueId: null, projectId: null,
 * restriction, expectedCredits}`; the client is the caller's row's. Viewers are refused. Generate first looks up its
 * request id: a repeat replays the first group and reserves nothing. The Books row is stored on the generation (never
 * in `params`) and linked when the file is stored.
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  formatClientParam,
  MEMBER_RESTRICTED,
  MEMBER_RESTRICTION_UNAVAILABLE,
  sameClient,
  scopeOfRow,
  STUDIO_BRIDGE_CALLERS,
  STUDIO_BRIDGE_MAX_ASSETS,
  STUDIO_BRIDGE_MAX_URL_IDS,
  STUDIO_BRIDGE_OPS,
  STUDIO_BRIDGE_TARGETS,
  STUDIO_BRIDGE_URL_TTL_SEC,
  studioBridgeAnswered,
  studioBridgeClientOf,
  studioBridgeFailed,
  studioBridgeRequested,
  studioGenerateRequestOf,
  type ActingRestriction,
  type ClientScope,
  type StudioBridgeOp,
  type StudioBridgeReason,
  type StudioBridgeTargetType,
} from "@partnersinbiz/pib-plugin-kit";
import { addLink, assetUrlsForPerson, getAssetRow, listAssets, type AssetRow } from "./assets.js";
import { StudioConfig } from "./config.js";
import { table } from "./db.js";
import { errorText, StudioError } from "./errors.js";
import { runDetached } from "./detach.js";
import { bridgeReplay, estimateGeneration, processQueue, requestGeneration, type Actor } from "./generation.js";
import { pageModelsFor, pageRequest } from "./page.js";
import { assertOpenToPerson } from "./scope.js";
import { canGenerate, geminiReady, memberRole } from "./service.js";

/** The person a bridge request works for: the same shape as the page's `person(context)`. */
export interface BridgePerson {
  companyId: string;
  role: string;
  userId: string;
  restriction: Exclude<ActingRestriction, "unavailable">;
}

/** What the route reads and writes; tests swap the database parts, the rules stay real. */
export interface BridgeDeps {
  memberRole: (ctx: PluginContext, companyId: string, actor: { type: string; userId: string }) => Promise<string | null>;
  listAssets: (ctx: PluginContext, companyId: string, filter: { scope: ClientScope; kind: string | null; search: string | null; targetType: string | null; targetId: string | null; limit: number }) => Promise<Array<{ id: string; name: string; kind: string; mime: string }>>;
  getAssetRow: (ctx: PluginContext, companyId: string, assetId: string) => Promise<AssetRow>;
  signUrls: (ctx: PluginContext, companyId: string, assetIds: string[], restriction: ActingRestriction) => Promise<{ urls: Record<string, string>; failed: string[] }>;
  linkedTargets: (ctx: PluginContext, companyId: string, assetIds: string[]) => Promise<Array<{ asset_id: string; target_type: string; target_id: string }>>;
  addLink: (ctx: PluginContext, companyId: string, assetId: string, type: string, targetId: string) => Promise<void>;
  imageModels: (ctx: PluginContext, companyId: string) => Promise<Array<{ id: string; label: string; ratios: string[]; resolutions: string[]; maxRefs: number }>>;
  /** The page's estimate and generate; generate also kicks the queue. Tests pass a fake provider runtime here. */
  estimate: (ctx: PluginContext, companyId: string, request: Record<string, unknown>, actor: Actor) => Promise<Record<string, unknown>>;
  generate: (ctx: PluginContext, companyId: string, request: Record<string, unknown>, actor: Actor) => Promise<Record<string, unknown>>;
  /** The first result of a request id seen before, or null. */
  replay: (ctx: PluginContext, companyId: string, requestId: string, userId: string) => Promise<Record<string, unknown> | null>;
}

const KINDS = new Set(["image", "video", "audio"]);
const TARGET_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const REQUEST_ID = /^[a-z0-9]{8,64}$/i;

async function linkedTargets(ctx: PluginContext, companyId: string, assetIds: string[]) {
  if (!assetIds.length) return [];
  const marks = assetIds.map((_, i) => `$${i + 2}`).join(", ");
  return ctx.db.query<{ asset_id: string; target_type: string; target_id: string }>(
    `SELECT asset_id, target_type, target_id FROM ${table(ctx, "asset_links")} WHERE company_id = $1 AND asset_id IN (${marks}) AND target_type IN ('book', 'pen_name')`,
    [companyId, ...assetIds],
  );
}

export const DEFAULT_BRIDGE_DEPS: BridgeDeps = {
  memberRole: (ctx, companyId, actor) => memberRole(ctx, companyId, actor),
  listAssets: (ctx, companyId, f) => listAssets(ctx, companyId, f),
  getAssetRow,
  signUrls: (ctx, companyId, ids, restriction) => assetUrlsForPerson(ctx, companyId, ids, restriction, STUDIO_BRIDGE_URL_TTL_SEC),
  linkedTargets,
  addLink,
  imageModels: async (ctx, companyId) =>
    pageModelsFor(await geminiReady(new StudioConfig(ctx, companyId)))
      .models.filter((m) => m.kind === "image")
      .map((m) => ({ id: m.id, label: m.label, ratios: [...m.ratios], resolutions: [...m.resolutions], maxRefs: m.maxRefs })),
  estimate: (ctx, companyId, request, actor) => estimateGeneration(ctx, companyId, request, actor),
  async generate(ctx, companyId, request, actor) {
    const out = await requestGeneration(ctx, companyId, request, actor);
    runDetached(() => void processQueue(ctx).catch((error) => ctx.logger.info("Studio queue kick failed", { error: errorText(error) })));
    return out;
  },
  replay: (ctx, companyId, requestId, userId) => bridgeReplay(ctx, companyId, requestId, userId),
};

class BridgeRefusal extends Error {
  constructor(readonly reason: StudioBridgeReason, message: string) {
    super(message);
  }
}

/**
 * The person on a bridge request. An empty userId or any restriction other than `restricted`/`unrestricted` is
 * `restriction_unknown` (the caller refuses `unavailable` before it emits; a missing answer is never read as "not
 * restricted"). No active membership is `forbidden`. The local board is an owner, exactly as on the page.
 */
export async function personFromBridge(ctx: PluginContext, companyId: string, payload: Record<string, unknown>, deps: Pick<BridgeDeps, "memberRole"> = DEFAULT_BRIDGE_DEPS): Promise<BridgePerson> {
  const userId = typeof payload.userId === "string" ? payload.userId.trim() : "";
  const restriction = payload.restriction;
  if (!userId || (restriction !== "restricted" && restriction !== "unrestricted")) {
    throw new BridgeRefusal("restriction_unknown", "Studio couldn't tell who this is for or what they may see, so nothing was shown.");
  }
  const role = await deps.memberRole(ctx, companyId, { type: "user", userId });
  if (!role) throw new BridgeRefusal("forbidden", "You are not an active member of this company.");
  return { companyId, role, userId, restriction };
}

/** The request's client, then the page's rule: a restricted member gets nothing filed under a client. */
function scopeFor(payload: Record<string, unknown>, me: BridgePerson): ClientScope {
  const client = studioBridgeClientOf(payload.client);
  if (client === undefined) throw new BridgeRefusal("bad_request", "The client on this request isn't one Studio knows how to read.");
  const scope: ClientScope = client ? { kind: client.kind, id: client.ref } : null;
  assertOpenToPerson(scope, me.restriction);
  return scope;
}

function targetOf(value: unknown): { type: StudioBridgeTargetType; id: string } | null | undefined {
  if (value === null || value === undefined) return null;
  const t = value as { type?: unknown; id?: unknown };
  if (!(STUDIO_BRIDGE_TARGETS as readonly unknown[]).includes(t.type) || typeof t.id !== "string" || !TARGET_ID.test(t.id)) return undefined;
  return { type: t.type as StudioBridgeTargetType, id: t.id };
}

const inScope = (row: AssetRow, scope: ClientScope) => sameClient(scopeOfRow(row), scope);

/** The page request for a bridge estimate or generate: only the fields the kit sends, the client from the row. */
function bridgeRequest(p: Record<string, unknown>, scope: ClientScope): Record<string, unknown> {
  const req = studioGenerateRequestOf(p.request);
  if (!req) throw new BridgeRefusal("bad_request", "A model and a prompt are required.");
  return pageRequest({ ...req, ...(scope ? { client: formatClientParam(scope) } : {}) });
}

function assertMayGenerate(me: BridgePerson): void {
  if (!canGenerate(me.role)) throw new BridgeRefusal("viewer", "Viewers can look at Studio but can't generate. Ask a company owner for member access.");
}

const personActor = (me: BridgePerson, expectedCredits?: number): Actor => ({ userId: me.userId, issueId: null, projectId: null, restriction: me.restriction, ...(expectedCredits === undefined ? {} : { expectedCredits }) });

type Handler = (ctx: PluginContext, me: BridgePerson, scope: ClientScope, payload: Record<string, unknown>, deps: BridgeDeps) => Promise<Record<string, unknown>>;

const HANDLERS: Record<StudioBridgeOp, Handler> = {
  async assets(ctx, me, scope, p, deps) {
    const target = targetOf(p.target);
    if (target === undefined) throw new BridgeRefusal("bad_request", "target must be a book or a pen name.");
    const kind = typeof p.kind === "string" && KINDS.has(p.kind) ? p.kind : null;
    const search = typeof p.search === "string" && p.search.trim() ? p.search.trim().slice(0, 200) : null;
    const limit = Math.min(Math.max(Math.trunc(Number(p.limit)) || STUDIO_BRIDGE_MAX_ASSETS, 1), STUDIO_BRIDGE_MAX_ASSETS);
    const rows = await deps.listAssets(ctx, me.companyId, { scope, kind, search, targetType: target?.type ?? null, targetId: target?.id ?? null, limit });
    const ids = rows.map((r) => r.id);
    const [signed, links] = await Promise.all([deps.signUrls(ctx, me.companyId, ids, me.restriction), deps.linkedTargets(ctx, me.companyId, ids)]);
    return {
      assets: rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        mime: r.mime,
        thumbUrl: signed.urls[r.id] ?? null,
        linked: links.filter((l) => l.asset_id === r.id).map((l) => ({ type: l.target_type, id: l.target_id })),
      })),
    };
  },

  async "asset-urls"(ctx, me, scope, p, deps) {
    const ids = Array.isArray(p.assetIds) ? [...new Set(p.assetIds.filter((id): id is string => typeof id === "string" && TARGET_ID.test(id)))] : [];
    if (!ids.length || ids.length > STUDIO_BRIDGE_MAX_URL_IDS) throw new BridgeRefusal("bad_request", `Ask for 1 to ${STUDIO_BRIDGE_MAX_URL_IDS} assets at a time.`);
    const refused: Array<{ id: string; reason: string }> = [];
    const open: string[] = [];
    for (const id of ids) {
      try {
        const row = await deps.getAssetRow(ctx, me.companyId, id);
        if (inScope(row, scope)) open.push(id);
        else refused.push({ id, reason: "wrong_client" });
      } catch (error) {
        refused.push({ id, reason: error instanceof StudioError && error.code === "unknown_asset" ? "not_found" : "failed" });
      }
    }
    const signed = open.length ? await deps.signUrls(ctx, me.companyId, open, me.restriction) : { urls: {}, failed: [] };
    for (const id of open) if (!signed.urls[id]) refused.push({ id, reason: "failed" });
    return { urls: signed.urls, refused, expiresInSec: STUDIO_BRIDGE_URL_TTL_SEC };
  },

  async link(ctx, me, scope, p, deps) {
    if (!canGenerate(me.role)) throw new BridgeRefusal("viewer", "Viewers can look at Studio but can't link its files.");
    const target = targetOf(p.target);
    const assetId = typeof p.assetId === "string" && TARGET_ID.test(p.assetId) ? p.assetId : "";
    if (!target || !assetId) throw new BridgeRefusal("bad_request", "assetId and a book or pen-name target are required.");
    let row: AssetRow;
    try {
      row = await deps.getAssetRow(ctx, me.companyId, assetId);
    } catch (error) {
      if (error instanceof StudioError && error.code === "unknown_asset") throw new BridgeRefusal("not_found", "That Studio file was not found.");
      throw error;
    }
    if (!inScope(row, scope)) throw new BridgeRefusal("wrong_client", "That Studio file belongs to other work than this book, so it can't be linked here.");
    await deps.addLink(ctx, me.companyId, assetId, target.type, target.id);
    return { assetId, targetType: target.type, targetId: target.id };
  },

  async models(ctx, me, _scope, _p, deps) {
    return { models: await deps.imageModels(ctx, me.companyId) };
  },

  async estimate(ctx, me, scope, p, deps) {
    assertMayGenerate(me);
    return deps.estimate(ctx, me.companyId, bridgeRequest(p, scope), personActor(me));
  },

  async generate(ctx, me, scope, p, deps) {
    assertMayGenerate(me);
    const requestId = String(p.requestId);
    // A retry of one confirm: the first result, nothing priced or reserved again.
    const seen = await deps.replay(ctx, me.companyId, requestId, me.userId);
    if (seen) return seen;
    const target = targetOf(p.target);
    if (!target) throw new BridgeRefusal("bad_request", "Generate needs the book or pen name the file is for.");
    const expected = typeof p.expectedCredits === "number" && Number.isFinite(p.expectedCredits) && p.expectedCredits > 0 ? p.expectedCredits : null;
    if (expected === null) throw new BridgeRefusal("bad_request", "Confirm an estimate first: expectedCredits is required.");
    const request = bridgeRequest(p, scope);
    const actor: Actor = { ...personActor(me, expected), bridge: { requestId, linkTargetType: target.type, linkTargetId: target.id } };
    return { replayed: false, ...(await deps.generate(ctx, me.companyId, request, actor)) };
  },
};

/** Studio's cap refusals, as one bridge reason. */
const CAP_CODES = new Set(["cap_reached", "cap_not_set", "provider_cap_reached", "run_limit", "board_daily_limit"]);

/** A Studio error as a typed bridge reason, with a message safe to show. */
function failureOf(error: unknown): { reason: StudioBridgeReason; hint: string } {
  if (error instanceof BridgeRefusal) return { reason: error.reason, hint: error.message };
  if (error instanceof StudioError) {
    if (error.code === MEMBER_RESTRICTED) return { reason: "restricted", hint: error.message };
    if (error.code === MEMBER_RESTRICTION_UNAVAILABLE) return { reason: "restriction_unknown", hint: error.message };
    if (error.code === "wrong_client" || error.code === "forbidden" || error.code === "estimate_changed") return { reason: error.code, hint: error.message };
    if (CAP_CODES.has(error.code)) return { reason: "cap_exceeded", hint: error.message };
    return { reason: "bad_request", hint: error.message };
  }
  return { reason: "failed", hint: "Studio couldn't answer just now. Try again in a moment." };
}

/** The op an event names, by exact name after the caller's prefix; null for anything else. */
export function bridgeOpOf(eventType: string, caller: string): StudioBridgeOp | null {
  const prefix = `plugin.${caller}.`;
  if (!eventType.startsWith(prefix)) return null;
  const bare = eventType.slice(prefix.length);
  return STUDIO_BRIDGE_OPS.find((op) => studioBridgeRequested(op) === bare) ?? null;
}

/** Subscribe to every allowlisted caller's bridge requests. Each gets exactly one reply, `.answered` or `.failed`. */
export function registerStudioBridge(ctx: PluginContext, deps: BridgeDeps = DEFAULT_BRIDGE_DEPS, callers: readonly string[] = STUDIO_BRIDGE_CALLERS): void {
  for (const caller of callers) {
    ctx.events.on(`plugin.${caller}.studio.*` as never, async (event: PluginEvent) => {
      const op = bridgeOpOf(String(event.eventType), caller);
      if (!op) return;
      const companyId = event.companyId;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const requestId = payload.requestId;
      if (!companyId || typeof requestId !== "string" || !REQUEST_ID.test(requestId)) return;
      const reply = (name: string, body: Record<string, unknown>) => ctx.events.emit(name as never, companyId, { ...body, requestId });
      try {
        // The host-set company wins; a payload naming another one is refused, never answered for it.
        if (payload.companyId !== undefined && payload.companyId !== companyId) throw new BridgeRefusal("forbidden", "This request names another company.");
        const me = await personFromBridge(ctx, companyId, payload, deps);
        const scope = scopeFor(payload, me);
        await reply(studioBridgeAnswered(op), await HANDLERS[op](ctx, me, scope, payload, deps));
      } catch (error) {
        const failure = failureOf(error);
        if (failure.reason === "failed") ctx.logger.warn("Studio bridge request failed", { op, caller, error: errorText(error) });
        await reply(studioBridgeFailed(op), failure).catch((e) => ctx.logger.warn("Studio bridge reply not sent", { op, error: errorText(e) }));
      }
    });
  }
}
