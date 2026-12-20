/**
 * The generation queue. A request is priced, checked against the cap and reserved, then waits in the queue. A
 * one-minute job submits, polls and stores, because renders outlast any action or tool call. Each unit of a batch is
 * its own row, so each is charged, refunded and retried on its own.
 *
 *   queued -> submitting -> submitted -> storing -> succeeded
 *                                    \-> failed
 *
 * Money rules:
 * - Refund only when the provider clearly charged nothing (refused, out of credits, reported failure).
 * - A submission that got no answer may have started. It's never sent again, and its credits stay spent.
 * - A worker restart can't double-spend: a row left in `submitting` is failed with its credits kept, never resubmitted.
 *
 * Providers (PAR-16131): a model runs on Gemini only through a catalog entry with `provider: "gemini"`; every other id
 * runs on Higgsfield. The row's `provider` column picks the provider again in the queue. A Gemini failure the provider
 * may have billed (`JobState.failed.charged = "maybe"`) keeps its credits, Gemini rows settle to max(estimate, usage),
 * and Gemini errors never pause the company or mark the Higgsfield balance empty.
 */
import { markOutOfFunds } from "./balance.js";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatClientParam, scopeOfRow, type ActingRestriction, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { addLink, getAssetRow, storeAsset } from "./assets.js";
import { StudioConfig } from "./config.js";
import { credits, iso, num, table } from "./db.js";
import { errorText, StudioError } from "./errors.js";
import { assertBoardDailyFits, ESTIMATE_CHANGED, type BoardMark } from "./board-generation.js";
import { adjust, assertFits, assertRunFits, capCheck, currentPeriod, refund, reserve, withCompanyLock, type LedgerTarget } from "./ledger.js";
import { DEFAULT_PRESET_MODEL, DEFAULT_PRESET_RATIO, PHOTO_PRESETS, buildPhotoPresetPrompt, getPhotoPreset } from "./presets.js";
import { assertAudioCount, assertJobCeiling, assertReferenceCount, findModel, providerOf, referenceIds, type ModelProvider } from "./models.js";
import { assertModel, FAKE_OUTPUT_PNG_BASE64, fakeProvider, fakeProviderOn, higgsfieldProvider, ProviderError, type GenerationProvider, type InlineImage } from "./provider.js";
import { assertStickersReady, matteSticker, PERMANENT_STICKER_CODES, STICKER_PROMPT_SUFFIX, STICKER_TAG } from "./sticker.js";
import { geminiClientFor } from "./gemini/client.js";
import { assertGeminiParams, assertInlineReferenceRows, DEFAULT_DECOMPOSE_PROMPT, GEMINI_LICENCE, GEMINI_LOCK, geminiProvider, isNanoBanana3, isProviderMarker, nb3TaskOf, readReferenceImages } from "./gemini/media.js";
import { checkGeminiCap, isTextRow, settleCredits } from "./gemini/price.js";
import { assertOpenToPerson, assertReachable, scopeForWork, scopeInput, type ResolvedScope } from "./scope.js";
import { isTablePriced, localCredits } from "./seedance-price.js";
import { getObject, MAX_ASSET_BYTES, objectUrl, sniffMime } from "./storage.js";

export const MAX_BATCH = 8;
/**
 * How long the provider may fetch a reference image or audio file. Signed in `submit`, just before the send (never at
 * insert, never stored or logged), so a job that waited in the queue still sends a fresh link.
 */
const REFERENCE_LINK_SEC = 30 * 60;
const MAX_PARAMS_BYTES = 16 * 1024;
const MAX_IN_FLIGHT = 4;
const LOST_AFTER_MS = 15 * 60 * 1000;
const JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MAX_STORE_ATTEMPTS = 10;
const MAX_RETRIES = 20;
const OUT_OF_CREDITS_PAUSE_MS = 30 * 60 * 1000;

export interface Runtime {
  /** The provider for one route; `key` is left out by runtimes that only know Higgsfield. */
  provider(config: StudioConfig, key?: ModelProvider): Promise<GenerationProvider>;
  download(url: string): Promise<Uint8Array<ArrayBuffer>>;
  now(): number;
  /** The sticker cut-out for a generation that asked for one (PAR-21344); tests replace it. */
  matte?(bytes: Uint8Array, id: string): Promise<Uint8Array<ArrayBuffer>>;
}

export interface GenerationRow {
  id: string;
  group_id: string;
  company_id: string;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  project_id: string | null;
  issue_id: string | null;
  agent_id: string | null;
  user_id: string | null;
  provider: string;
  model: string;
  prompt: string;
  params: unknown;
  name: string | null;
  status: string;
  period: string;
  estimated_credits: unknown;
  actual_credits: unknown;
  provider_job_id: string | null;
  output_url: string | null;
  attempts: unknown;
  asset_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: unknown;
  updated_at: unknown;
  submitted_at: unknown;
  finished_at: unknown;
  reference_asset_ids?: unknown;
  /** Set by the Books bridge (migration 011): the caller's request id on the group's first row, and where the file links. */
  bridge_request_id?: string | null;
  link_target_type?: string | null;
  link_target_id?: string | null;
  /** Migration 012: cut the stored result out into a sticker asset. */
  sticker?: boolean | null;
}

function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const low = ip.toLowerCase();
    if (low.startsWith("::ffff:")) return isPrivateAddress(low.slice(7));
    return low === "::1" || low === "::" || /^f[cd]/.test(low) || /^fe[89ab]/.test(low);
  }
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

export interface PinnedAddress {
  address: string;
  family: number;
}

export interface DownloadResponse {
  status: number;
  header(name: string): string | null;
  body: AsyncIterable<Uint8Array>;
  /** Drops the connection; safe to call after the body was read. */
  close(): void;
}

/** How a download reaches the network. Swapped in tests; the default never follows a redirect. */
export interface DownloadTransport {
  resolve(host: string): Promise<PinnedAddress[]>;
  get(url: URL, pinned: PinnedAddress, signal: AbortSignal): Promise<DownloadResponse>;
}

/** A lookup that always answers with the address that was checked, so the connection can't be rebound by a second DNS answer. */
export function pinnedLookup(pinned: PinnedAddress): LookupFunction {
  return (_host, options, callback) => {
    if (options.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
    else callback(null, pinned.address, pinned.family);
  };
}

export const httpsTransport: DownloadTransport = {
  async resolve(host) {
    const family = isIP(host);
    if (family) return [{ address: host, family }];
    return lookup(host, { all: true, verbatim: true });
  },
  get(url, pinned, signal) {
    return new Promise((resolve, reject) => {
      // node:https never follows a redirect, and TLS still checks the certificate against the URL's own host name.
      const req = httpsRequest(url, { method: "GET", signal, headers: { "User-Agent": "pib-studio/1.0" }, lookup: pinnedLookup(pinned) }, (res) => {
        resolve({
          status: res.statusCode ?? 0,
          header: (name) => {
            const value = res.headers[name.toLowerCase()];
            return (Array.isArray(value) ? value[0] : value) ?? null;
          },
          body: res,
          close: () => res.destroy(),
        });
      });
      req.on("error", reject);
      req.end();
    });
  },
};

export interface DownloadOptions {
  transport?: DownloadTransport;
  maxBytes?: number;
  timeoutMs?: number;
}

/**
 * A provider's result URL is still a URL from outside: https and a public address only, one request to the address
 * that was checked (no redirects, no second lookup), and a size limit enforced while the body streams in.
 */
export async function downloadOutput(url: string, options: DownloadOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  const transport = options.transport ?? httpsTransport;
  const maxBytes = options.maxBytes ?? MAX_ASSET_BYTES;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("The result is not on an https URL");
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  const addresses = await transport.resolve(host);
  if (!addresses[0] || addresses.some((a) => isPrivateAddress(a.address))) throw new Error("The result URL points at a private address");
  const res = await transport.get(parsed, addresses[0], AbortSignal.timeout(options.timeoutMs ?? 300_000));
  try {
    if (res.status >= 300 && res.status < 400) throw new Error(`The result URL redirects (HTTP ${res.status}); Studio doesn't follow redirects`);
    if (res.status < 200 || res.status >= 300) throw new Error(`Download failed: HTTP ${res.status}`);
    const tooBig = "The result is larger than Studio stores";
    if (Number(res.header("content-length") ?? 0) > maxBytes) throw new Error(tooBig);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new Error(tooBig);
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    res.close();
  }
}

export const defaultRuntime: Runtime = {
  // Gemini under PIB_STUDIO_FAKE_PROVIDER=1 gets the fake client (no key read, no network).
  provider: async (config, key = "higgsfield") => (key === "gemini" ? geminiProvider(await geminiClientFor(config)) : fakeProviderOn() ? fakeProvider() : higgsfieldProvider(await config.higgsfieldKey())),
  download: (url) => (fakeProviderOn() ? Promise.resolve(new Uint8Array(Buffer.from(FAKE_OUTPUT_PNG_BASE64, "base64"))) : downloadOutput(url)),
  now: () => Date.now(),
};

type ReferenceRow = Awaited<ReturnType<typeof getAssetRow>>;

/**
 * Each reference must be in this company, filed under the request's own client (or own work), and of the asked kind:
 * an image, audio, or (at send time, where image and audio ids share one stored list) either.
 */
async function referenceRows(ctx: PluginContext, companyId: string, scope: ClientScope, ids: string[], kind: "image" | "audio" | null): Promise<ReferenceRow[]> {
  const rows: ReferenceRow[] = [];
  for (const id of ids) {
    const row = await getAssetRow(ctx, companyId, id);
    if ((row.client_kind ?? null) !== (scope?.kind ?? null) || (row.client_ref ?? null) !== (scope?.id ?? null)) {
      throw new StudioError(`Asset ${id} is filed under another client, so it can't be a reference here.`, "wrong_client");
    }
    if (kind === "audio" ? row.kind !== "audio" : row.kind !== "image" && !(kind === null && row.kind === "audio")) {
      throw new StudioError(kind === "audio" ? `Asset ${id} is not audio, so it can't be an audio reference.` : `Asset ${id} is not an image, so it can't be a reference.`, "bad_request");
    }
    rows.push(row);
  }
  return rows;
}

/**
 * The provider body with short-lived signed links to the references, images in the model's image field and audio in
 * its audio field (a string for `*_url`, a list for `*_urls`). Never stored. Image-only bodies are as before PAR-8435.
 */
async function withReferences(config: StudioConfig, companyId: string, model: string, body: Record<string, unknown>, rows: ReferenceRow[]): Promise<Record<string, unknown>> {
  if (rows.length === 0) return body;
  const images = rows.filter((row) => row.kind !== "audio");
  const audio = rows.filter((row) => row.kind === "audio");
  const known = findModel(model);
  const field = known?.refField;
  if (images.length > 0 && !field) throw new StudioError(`${model} takes no reference images in Studio.`, "bad_request");
  const audioField = known?.audioRefField;
  if (audio.length > 0) {
    if (!audioField) throw new StudioError(`${model} takes no audio in Studio.`, "bad_request");
    assertAudioCount(model, audio.length);
  }
  const bucket = await config.bucket();
  const sign = (list: ReferenceRow[]) => list.map((row) => objectUrl(bucket, companyId, "GET", row.r2_key, REFERENCE_LINK_SEC));
  let out = body;
  // `inline` (Gemini): the worker sends the bytes at submit; no link is made.
  if (images.length > 0 && field !== "inline") {
    const urls = sign(images);
    out = { ...out, [field!]: field === "image_url" ? urls[0] : urls };
  }
  if (audio.length > 0) {
    const urls = sign(audio);
    out = { ...out, [audioField!]: audioField === "audio_url" ? urls[0] : urls };
  }
  return out;
}

function storedReferenceIds(value: unknown): string[] {
  const list = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : [];
}

function rowScope(row: GenerationRow): ClientScope {
  return row.client_ref ? ({ kind: row.client_kind, id: row.client_ref } as ClientScope) : null;
}

/** The route a stored row runs on: Gemini only for rows written as Gemini; everything else (`fake` too) is Higgsfield. */
function routeOf(row: Pick<GenerationRow, "provider">): ModelProvider {
  return row.provider === "gemini" ? "gemini" : "higgsfield";
}

/** The provider for a model's route. A runtime that answers with the other provider is refused: nothing is written. */
async function routedProvider(runtime: Runtime, config: StudioConfig, model: string): Promise<GenerationProvider> {
  const route = providerOf(model);
  const provider = await runtime.provider(config, route);
  if ((route === "gemini") !== (provider.key === "gemini")) throw new StudioError(`Studio has no provider set up for ${model}, so nothing was started.`, "not_configured");
  return provider;
}

/** Runs `work` under the company lock, and for Gemini also under the shared Gemini cap lock (the order music uses). */
function underLocks<T>(companyId: string, route: ModelProvider, work: () => Promise<T>): Promise<T> {
  return withCompanyLock(companyId, () => (route === "gemini" ? withCompanyLock(GEMINI_LOCK, work) : work()));
}

function target(row: GenerationRow): LedgerTarget {
  return { generationId: row.id, companyId: row.company_id, clientKind: row.client_kind, clientRef: row.client_ref, period: row.period };
}

export interface Actor {
  agentId?: string | null;
  runId?: string | null;
  userId?: string | null;
  issueId?: string | null;
  projectId?: string | null;
  /**
   * Set on the person path (the page's actions): core's member-restriction answer. A restricted member's client work
   * is refused right after the scope is known, before any price, reserve or provider call (PAR-14274). Agent tools
   * leave it out: their run's project limits them (`scopeForWork`).
   */
  restriction?: ActingRestriction;
  /**
   * Set for a board generation (PAR-14281): a card click, or an agent run bound to a board chat thread. The row gets
   * origin `board`, the person and the card's inputs, and the person's daily limit applies before any provider call.
   */
  board?: BoardMark;
  /** The total the person confirmed. A different price at the click refuses with `estimate_changed`, nothing reserved. */
  expectedCredits?: number;
  /**
   * Whose work it is, already decided by the board (PAR-14835): a card click, or a run bound to a board chat thread.
   * Set, it replaces `scopeForWork`; the board's resolve fails closed and the caller has refused any other client.
   */
  scope?: ResolvedScope;
  /**
   * Set by the Books bridge (PAR-20679): the caller's request id, kept on the group's first row so a retry replays the
   * first result and reserves nothing, and the Books row the stored file is linked to. Never part of `params`.
   */
  bridge?: BridgeMark;
}

export interface BridgeMark {
  requestId: string;
  linkTargetType: string;
  linkTargetId: string;
}

/**
 * A bridge request seen before: the group it made, as `requestGeneration` returned it, with `replayed: true`. Null when
 * the id is new. Only the person who made it gets it back; anyone else is refused.
 */
export async function bridgeReplay(ctx: PluginContext, companyId: string, requestId: string, userId: string | null) {
  const first = await ctx.db.query<GenerationRow>(`SELECT * FROM ${table(ctx, "generations")} WHERE company_id = $1 AND bridge_request_id = $2`, [companyId, requestId]);
  if (!first[0]) return null;
  if ((first[0].user_id ?? null) !== (userId ?? null)) throw new StudioError("That request id belongs to someone else's generation.", "bad_request");
  const rows = await ctx.db.query<GenerationRow>(`SELECT * FROM ${table(ctx, "generations")} WHERE company_id = $1 AND group_id = $2 ORDER BY created_at, id`, [companyId, first[0].group_id]);
  // The first row leads, as the first call listed it.
  const ordered = [first[0], ...rows.filter((r) => r.id !== first[0]!.id)];
  return {
    groupId: first[0].group_id,
    generationIds: ordered.map((r) => r.id),
    model: first[0].model,
    batchSize: ordered.length,
    status: first[0].status,
    creditsReserved: credits(ordered.reduce((sum, r) => sum + num(r.estimated_credits), 0)),
    client: scopeOfRow(first[0]),
    replayed: true as const,
  };
}

/**
 * Before the provider is asked for a price: a Gemini model is refused once Gemini's monthly cap is used up (under the
 * Gemini lock), and a board generation on the daily limit or an unset or zero cap.
 */
async function boardPrecheck(ctx: PluginContext, companyId: string, actor: Actor, scope: ClientScope, batch: number, now: number, model: string): Promise<number | null> {
  // 0.0001 is the smallest credit amount: refused once nothing at all is left.
  if (providerOf(model) === "gemini") await withCompanyLock(GEMINI_LOCK, () => checkGeminiCap(ctx, currentPeriod(new Date(now)), 0.0001));
  if (!actor.board) return null;
  const used = await assertBoardDailyFits(ctx, companyId, actor.board, batch, now);
  assertFits(await capCheck(ctx, companyId, scope, currentPeriod(new Date(now))), 0);
  return used;
}

/** The one duration check: the model's own field, a listed whole number of seconds, else the model's default. */
function applyDuration(model: string, body: Record<string, unknown>): void {
  const known = findModel(model);
  const field = known?.durationField ?? null;
  if (!field) {
    if ("duration" in body || "duration_seconds" in body) throw new StudioError(`${known?.label ?? model} takes no duration in Studio.`, "no_duration");
    return;
  }
  if (body[field] === undefined || body[field] === null) {
    body[field] = known!.defaultDuration;
    return;
  }
  if (typeof body[field] !== "number" || !known!.durations.includes(body[field] as number)) {
    const list = known!.durations.length > 4 ? `${known!.durations[0]} to ${known!.durations[known!.durations.length - 1]}` : known!.durations.join(" or ");
    throw new StudioError(`${known!.label} takes a duration of ${list} seconds (a number).`, "bad_duration");
  }
}

export function requestBody(params: Record<string, unknown>): { model: string; prompt: string; body: Record<string, unknown>; references: string[]; audio: string[] } {
  const presetId = params.preset === undefined || params.preset === null || params.preset === "" ? null : params.preset;
  const preset = presetId === null ? null : getPhotoPreset(presetId);
  if (presetId !== null && !preset) throw new StudioError(`Unknown preset ${String(presetId)}. Known presets: ${PHOTO_PRESETS.map((p) => p.id).join(", ")}.`, "unknown_preset");
  const model = String(params.model ?? (preset ? DEFAULT_PRESET_MODEL : "")).trim();
  assertModel(model);
  const extra = params.params ?? {};
  if (typeof extra !== "object" || Array.isArray(extra) || extra === null) throw new StudioError("params must be an object of the model's own fields.", "bad_request");
  const nb3Task = isNanoBanana3(model) ? nb3TaskOf(extra as Record<string, unknown>) : null;
  // With a preset, "prompt" is only the optional note; the preset builds the wording.
  // For Nano Banana 3 upscale / decompose, a blank prompt gets a safe default.
  const sticker = params.sticker === true;
  // The Sticker preset (PAR-21344): image models only; the cut-out afterwards costs nothing.
  if (sticker && (findModel(model)?.kind !== "image" || nb3Task !== null)) throw new StudioError("Stickers are made with an image model, as a plain picture (not Upscale, Editable SVG or Split layers).", "bad_request");
  const typed = (preset ? buildPhotoPresetPrompt(preset, String(params.prompt ?? "")) : String(params.prompt ?? "")).trim();
  const rawPrompt = sticker && typed ? `${typed}, ${STICKER_PROMPT_SUFFIX}` : typed;
  const prompt = rawPrompt || (nb3Task === "upscale" ? "Upscale image" : nb3Task === "decompose" ? DEFAULT_DECOMPOSE_PROMPT : "");
  if (!prompt) throw new StudioError("prompt is required.", "bad_request");
  const defaults = preset ? { aspect_ratio: DEFAULT_PRESET_RATIO } : {};
  const body: Record<string, unknown> = { ...defaults, ...(extra as Record<string, unknown>), prompt };
  applyDuration(model, body);
  const known = findModel(model);
  // Native dialogue: the line is in the prompt and the model makes the sound, so audio is always on.
  if (known?.nativeDialogue) {
    if (body.generate_audio !== undefined && body.generate_audio !== true) throw new StudioError(`${known.label} speaks the line in the prompt, so generate_audio is always true.`, "bad_request");
    body.generate_audio = true;
  }
  if (JSON.stringify(body).length > MAX_PARAMS_BYTES) throw new StudioError("The request is too long.", "bad_request");
  // Gemini's body has no free-form fields: a URL or unknown field is refused, not sent.
  if (providerOf(model) === "gemini") {
    assertGeminiParams(model, body);
    Object.assign(body, GEMINI_LICENCE);
  }
  const references = referenceIds(params.referenceAssetIds);
  const field = findModel(model)?.refField;
  if (references.length > 0 && field && field in body) throw new StudioError(`Pass reference images as referenceAssetIds, not as ${field}.`, "bad_request");
  // A caller may still give its own public link in the model's field; then the minimum is met without library assets.
  if (!(field && field in body)) assertReferenceCount(model, references.length);
  if ((nb3Task === "upscale" || nb3Task === "decompose") && references.length === 0) {
    throw new StudioError(`${known?.label ?? model} (${nb3Task}) requires at least 1 reference image in referenceAssetIds.`, "bad_request");
  }
  const audio = referenceIds(params.audioAssetIds, "audioAssetIds");
  const audioField = known?.audioRefField;
  if (audio.length > 0 && audioField && audioField in body) throw new StudioError(`Pass audio as audioAssetIds, not as ${audioField}.`, "bad_request");
  if (!(audioField && audioField in body)) assertAudioCount(model, audio.length);
  return { model, prompt, body, references, audio };
}

/**
 * The one price read: Studio's own table for table-priced models (Seedance), else the provider's `/estimate`. A price
 * must be a finite number above zero; anything else is "no price", never a free job.
 */
export async function estimateEach(provider: GenerationProvider, model: string, body: Record<string, unknown>, references = 0): Promise<number> {
  const each = localCredits(model, body) ?? (await (references > 0 ? provider.estimate(model, body, references) : provider.estimate(model, body)));
  if (typeof each !== "number" || !Number.isFinite(each) || each <= 0) throw new StudioError(`Studio has no price for ${model}, so nothing was started.`, "no_price");
  return each;
}

export async function estimateGeneration(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: Actor, runtime = defaultRuntime) {
  const { model, body, references, audio } = requestBody(params);
  const batch = batchSize(params);
  if (params.sticker === true) assertStickersReady();
  const where = actor.scope ?? (await scopeForWork(ctx, companyId, scopeInput(params), actor.projectId ?? null));
  if (actor.restriction) assertOpenToPerson(where.scope, actor.restriction);
  const usedToday = await boardPrecheck(ctx, companyId, actor, where.scope, batch, runtime.now(), model);
  const config = new StudioConfig(ctx, companyId);
  const refs = [...(await referenceRows(ctx, companyId, where.scope, references, "image")), ...(await referenceRows(ctx, companyId, where.scope, audio, "audio"))];
  if (findModel(model)?.refField === "inline") assertInlineReferenceRows(refs);
  const each = await estimateEach(await routedProvider(runtime, config, model), model, await withReferences(config, companyId, model, body, refs), refs.length);
  assertJobCeiling(model, each, audio.length > 0);
  const check = await capCheck(ctx, companyId, where.scope);
  const board = actor.board ? { dailyLimit: actor.board.dailyLimit, usedToday, client: where.scope ? formatClientParam(where.scope) : null, clientName: where.client?.name ?? null } : {};
  return { model, batchSize: batch, creditsEach: each, creditsTotal: credits(each * batch), monthlyCap: check.cap.monthlyCredits, capSource: check.cap.source, usedThisMonth: check.used, remaining: check.remaining, ...board };
}

function batchSize(params: Record<string, unknown>): number {
  const batch = params.batchSize === undefined ? 1 : Number(params.batchSize);
  if (!Number.isInteger(batch) || batch < 1 || batch > MAX_BATCH) throw new StudioError(`batchSize must be a whole number from 1 to ${MAX_BATCH}.`, "bad_request");
  return batch;
}

/** Preset generations are named by style plus a slice of the note, so files from one style differ. */
function presetName(params: Record<string, unknown>, prompt: string): string {
  const label = getPhotoPreset(params.preset)?.label;
  if (!label) return prompt.slice(0, 80);
  const note = String(params.prompt ?? "").trim().slice(0, 40);
  return note ? `${label}: ${note}` : label;
}

export async function requestGeneration(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: Actor, runtime = defaultRuntime) {
  const { model, prompt, body, references, audio } = requestBody(params);
  const batch = batchSize(params);
  if (params.sticker === true) assertStickersReady();
  const projectId = actor.projectId ?? null;
  const where: ResolvedScope = actor.scope ?? (await scopeForWork(ctx, companyId, scopeInput(params), projectId));
  if (actor.restriction) assertOpenToPerson(where.scope, actor.restriction);
  await boardPrecheck(ctx, companyId, actor, where.scope, batch, runtime.now(), model);
  const config = new StudioConfig(ctx, companyId);
  const refs = [...(await referenceRows(ctx, companyId, where.scope, references, "image")), ...(await referenceRows(ctx, companyId, where.scope, audio, "audio"))];
  if (findModel(model)?.refField === "inline") assertInlineReferenceRows(refs);
  const route = providerOf(model);
  const provider = await routedProvider(runtime, config, model);
  const each = await estimateEach(provider, model, await withReferences(config, companyId, model, body, refs), refs.length);
  // Before the lock: an over-ceiling job writes no row and no reserve.
  assertJobCeiling(model, each, audio.length > 0);
  // Image and audio ids share the one stored list (no migration); `submit` splits them by asset kind.
  const stored = [...references, ...audio];
  const total = credits(each * batch);
  if (actor.expectedCredits !== undefined && credits(actor.expectedCredits) !== total) {
    throw new StudioError(`The price changed to ${total} credits since the estimate (${credits(actor.expectedCredits)}). Nothing was started; check the new estimate and confirm again.`, ESTIMATE_CHANGED);
  }
  const name = typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 200) : (presetName(params, prompt));
  const groupId = randomUUID();
  const ids = Array.from({ length: batch }, () => randomUUID());
  const period = currentPeriod(new Date(runtime.now()));

  const after = await underLocks(companyId, route, async () => {
    // Again under the lock: two retries of one bridge request in flight together reserve once.
    if (actor.bridge) {
      const seen = await bridgeReplay(ctx, companyId, actor.bridge.requestId, actor.userId ?? null);
      if (seen) return seen;
    }
    const check = await capCheck(ctx, companyId, where.scope, period);
    assertFits(check, total);
    // Gemini's shared USD cap (all companies), read inside the Gemini lock, before any row or reserve.
    if (route === "gemini") await checkGeminiCap(ctx, period, total);
    // Agent tool calls carry a run id; people on the page don't, and they already confirm an estimate first.
    if (actor.runId) await assertRunFits(ctx, companyId, actor.runId, total, actor.agentId);
    // The daily count again, in the same lock as the cap check and the reserve: two clicks at 19 of 20 can't both pass.
    if (actor.board) await assertBoardDailyFits(ctx, companyId, actor.board, batch, runtime.now());
    for (const [i, id] of ids.entries()) {
      // The request id goes on the first row only (one row per id, migration 011's unique index); every row links.
      await ctx.db.execute(
        `INSERT INTO ${table(ctx, "generations")} (id, group_id, company_id, client_kind, client_ref, client_name, project_id, issue_id, agent_id, run_id, user_id, provider, model, prompt, params, name, status, period, estimated_credits, reference_asset_ids, origin, acting_user_id, input_keys, bridge_request_id, link_target_type, link_target_id, sticker)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, 'queued', $17, $18, $19::jsonb, $20, $21, $22::jsonb, $23, $24, $25, $26)`,
        [id, groupId, companyId, where.scope?.kind ?? null, where.scope?.id ?? null, where.client?.name ?? null, projectId, actor.issueId ?? null, actor.agentId ?? null, actor.runId ?? null, actor.userId ?? null, provider.key, model, prompt, JSON.stringify(body), name, period, each, JSON.stringify(stored), actor.board ? "board" : null, actor.board?.userId ?? null, JSON.stringify(actor.board?.inputKeys ?? []), i === 0 ? actor.bridge?.requestId ?? null : null, actor.bridge?.linkTargetType ?? null, actor.bridge?.linkTargetId ?? null, params.sticker === true],
      );
      await reserve(ctx, { generationId: id, companyId, clientKind: where.scope?.kind ?? null, clientRef: where.scope?.id ?? null, period }, each);
    }
    return credits(check.used + total);
  });

  if (typeof after !== "number") return after;
  return { groupId, generationIds: ids, model, batchSize: batch, status: "queued", creditsReserved: total, usedThisMonthAfter: after, client: where.scope };
}

function generationOut(row: GenerationRow, extraAssets?: Array<{ id: string; name: string }>) {
  const assetIds = extraAssets && extraAssets.length > 0 ? extraAssets.map((a) => a.id) : row.asset_id ? [row.asset_id] : [];
  return {
    id: row.id,
    groupId: row.group_id,
    status: row.status,
    model: row.model,
    assetId: row.asset_id,
    ...(assetIds.length > 1 ? { assetIds } : {}),
    // A Gemini write (gemini/write.ts) is text returned to its caller, never a file: no asset id to open.
    output: isTextRow(row) ? ("text" as const) : ("file" as const),
    estimatedCredits: num(row.estimated_credits),
    actualCredits: row.actual_credits == null ? null : num(row.actual_credits),
    error: row.error_message,
    errorCode: row.error_code,
    createdAt: iso(row.created_at),
    finishedAt: iso(row.finished_at),
  };
}

async function assetsForGenerations(ctx: PluginContext, companyId: string, genIds: readonly string[]): Promise<Map<string, Array<{ id: string; name: string }>>> {
  const out = new Map<string, Array<{ id: string; name: string }>>();
  if (genIds.length === 0) return out;
  const rows = await ctx.db.query<{ id: string; name: string; generation_id: string | null }>(
    `SELECT id, name, generation_id FROM ${table(ctx, "assets")} WHERE company_id = $1 AND generation_id IN (SELECT jsonb_array_elements_text($2::jsonb)) ORDER BY created_at ASC, id ASC`,
    [companyId, JSON.stringify([...genIds])],
  );
  for (const r of rows) {
    if (!r.generation_id) continue;
    const list = out.get(r.generation_id) ?? [];
    list.push({ id: r.id, name: r.name });
    out.set(r.generation_id, list);
  }
  return out;
}

export async function generationStatus(ctx: PluginContext, companyId: string, params: Record<string, unknown>, projectId: string | null) {
  const id = String(params.generationId ?? params.groupId ?? "").trim();
  if (!id) throw new StudioError("generationId or groupId is required.", "bad_request");
  const rows = await ctx.db.query<GenerationRow>(`SELECT * FROM ${table(ctx, "generations")} WHERE company_id = $1 AND (id = $2 OR group_id = $2) ORDER BY created_at`, [companyId, id]);
  if (!rows[0]) throw new StudioError(`Generation ${id} was not found in this company.`, "unknown_generation");
  await assertReachable(ctx, companyId, scopeOfRow(rows[0]), projectId);
  const byGen = await assetsForGenerations(ctx, companyId, rows.map((r) => r.id));
  return { generations: rows.map((r) => generationOut(r, byGen.get(r.id))) };
}

async function update(ctx: PluginContext, row: GenerationRow, fields: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(fields);
  const sets = keys.map((key, i) => `${key} = $${i + 2}`).join(", ");
  await ctx.db.execute(`UPDATE ${table(ctx, "generations")} SET ${sets}, updated_at = now() WHERE id = $1`, [row.id, ...keys.map((key) => fields[key])]);
  Object.assign(row, fields);
}

async function fail(ctx: PluginContext, runtime: Runtime, row: GenerationRow, code: string, message: string, options: { refund: boolean }): Promise<void> {
  await update(ctx, row, { status: "failed", error_code: code, error_message: message.slice(0, 500), finished_at: new Date(runtime.now()).toISOString() });
  if (options.refund) await refund(ctx, target(row), num(row.estimated_credits));
  await reportIfGroupDone(ctx, row);
}

const OPEN = ["queued", "submitting", "submitted", "storing"];

/**
 * One comment on the issue when a whole batch is settled, then a wake for the assigned agent: a plugin's comment wakes
 * nobody by itself. Agents don't need to poll. The result is already saved, so a refused wake (no agent assigned, issue
 * closed, blocked or over budget) only gets logged.
 */
async function reportIfGroupDone(ctx: PluginContext, row: GenerationRow): Promise<void> {
  if (!row.issue_id) return;
  try {
    const rows = await ctx.db.query<GenerationRow>(`SELECT * FROM ${table(ctx, "generations")} WHERE group_id = $1 ORDER BY created_at`, [row.group_id]);
    if (rows.some((r) => OPEN.includes(r.status))) return;
    const byGen = await assetsForGenerations(ctx, row.company_id, rows.filter((r) => r.status === "succeeded").map((r) => r.id));
    const lines = rows.flatMap((r) => {
      if (r.status !== "succeeded") return [`- Failed: ${r.error_message ?? "unknown"}`];
      const assets = byGen.get(r.id);
      if (assets && assets.length > 1) return assets.map((a) => `- Asset \`${a.id}\` (${a.name})`);
      return [r.asset_id ? `- Asset \`${r.asset_id}\` (${r.name ?? "untitled"})` : `- Text (${r.name ?? "untitled"}), returned when it was written; no file`];
    });
    const done = rows.filter((r) => r.status === "succeeded").length;
    await ctx.issues.createComment(row.issue_id, `Studio finished ${done} of ${rows.length} from ${row.model}.\n${lines.join("\n")}\n\nOpen a file with \`studio-get-asset\`.`, row.company_id);
  } catch (error) {
    ctx.logger.info("Studio result comment skipped", { error: errorText(error) });
    return;
  }
  try {
    await ctx.issues.requestWakeup(row.issue_id, row.company_id, { reason: "studio_generation_finished", idempotencyKey: `studio-finished:${row.group_id}` });
  } catch (error) {
    ctx.logger.info("Studio wake skipped", { issueId: row.issue_id, error: errorText(error) });
  }
}

/** Stops one company's queue for a while once Higgsfield says the balance is empty. Forgotten on restart, by design. */
const pausedUntil = new Map<string, number>();
let running = false;

export function resetQueueStateForTests(): void {
  pausedUntil.clear();
  running = false;
}

/** A voiceover (video-edit/voiceover.ts) still `synthesizing` after this long lost its run. */
export const SYNTH_LOST_AFTER_MS = 10 * 60 * 1000;

/** Fails stale `synthesizing` rows without a refund: the provider may have charged. Conditional, so it never races the action's own settle. */
async function sweepSynthesizing(ctx: PluginContext, runtime: Runtime): Promise<number> {
  const cutoff = new Date(runtime.now() - SYNTH_LOST_AFTER_MS).toISOString();
  const rows = await ctx.db.query<GenerationRow>(`SELECT * FROM ${table(ctx, "generations")} WHERE status = 'synthesizing' AND updated_at < $1 ORDER BY created_at LIMIT 200`, [cutoff]);
  let failed = 0;
  for (const row of rows) {
    const message = isTextRow(row) ? "Studio stopped while Gemini was writing this. It wasn't sent again, and its credits stay spent." : "Studio stopped while making this voiceover. It wasn't sent again, and its credits stay spent.";
    const finished = new Date(runtime.now()).toISOString();
    const moved = await ctx.db.execute(
      `UPDATE ${table(ctx, "generations")} SET status = 'failed', error_code = 'lost_submission', error_message = $2, finished_at = $3, updated_at = now() WHERE id = $1 AND status = 'synthesizing'`,
      [row.id, message, finished],
    );
    if (!moved.rowCount) continue;
    failed += 1;
    await reportIfGroupDone(ctx, Object.assign(row, { status: "failed", error_code: "lost_submission", error_message: message, finished_at: finished }));
  }
  return failed;
}

export async function processQueue(ctx: PluginContext, runtime: Runtime = defaultRuntime): Promise<{ submitted: number; stored: number; failed: number }> {
  const totals = { submitted: 0, stored: 0, failed: 0 };
  if (running) return totals;
  running = true;
  const configs = new Map<string, StudioConfig>();
  const providers = new Map<string, Promise<GenerationProvider>>();
  const configOf = (companyId: string) => {
    let config = configs.get(companyId);
    if (!config) configs.set(companyId, (config = new StudioConfig(ctx, companyId)));
    return config;
  };
  // One provider per company and route, picked from the row's own provider column (PAR-16131).
  const providerOfRow = (row: GenerationRow) => {
    const route = routeOf(row);
    const key = `${row.company_id}\u0000${route}`;
    let found = providers.get(key);
    if (!found) {
      found = route === "gemini" ? runtime.provider(configOf(row.company_id), "gemini") : runtime.provider(configOf(row.company_id));
      providers.set(key, found);
    }
    return found;
  };
  try {
    totals.failed += await sweepSynthesizing(ctx, runtime);
    const open = await ctx.db.query<GenerationRow>(
      `SELECT * FROM ${table(ctx, "generations")} WHERE status IN ('queued', 'submitting', 'submitted', 'storing') ORDER BY created_at LIMIT 200`,
    );
    const inFlight = new Map<string, number>();
    const count = (companyId: string, by: number) => inFlight.set(companyId, (inFlight.get(companyId) ?? 0) + by);
    for (const row of open) if (row.status === "submitting" || row.status === "submitted") count(row.company_id, 1);

    for (const row of open) {
      try {
        if (row.status === "submitting") {
          if (runtime.now() - new Date(String(row.updated_at)).getTime() > LOST_AFTER_MS) {
            count(row.company_id, -1);
            await fail(ctx, runtime, row, "lost_submission", "Studio stopped while sending this to the provider, so it may have started. It wasn't sent again, and its credits stay spent.", { refund: false });
            totals.failed += 1;
          }
        } else if (row.status === "submitted") {
          if (await poll(ctx, runtime, row, await providerOfRow(row))) count(row.company_id, -1);
        }
      } catch (error) {
        ctx.logger.info("Studio poll failed", { generationId: row.id, error: errorText(error) });
      }
    }

    // Stored one at a time: a video is held in memory while it moves.
    for (const row of open) {
      if (row.status !== "storing") continue;
      // Only a Gemini row needs its provider to store (the bytes come from Google). A missing key holds it back.
      let provider: GenerationProvider | null = null;
      if (routeOf(row) === "gemini") {
        try {
          provider = await providerOfRow(row);
        } catch (error) {
          ctx.logger.info("Studio store held back", { generationId: row.id, error: errorText(error) });
          continue;
        }
      }
      if (await store(ctx, runtime, row, configOf(row.company_id), provider)) totals.stored += 1;
      else if ((row.status as string) === "failed") totals.failed += 1;
    }

    for (const row of open) {
      if (row.status !== "queued") continue;
      const until = pausedUntil.get(row.company_id);
      if (until && until > runtime.now()) continue;
      if ((inFlight.get(row.company_id) ?? 0) >= MAX_IN_FLIGHT) continue;
      try {
        const outcome = await submit(ctx, runtime, row, await providerOfRow(row), configOf(row.company_id));
        if (outcome === "submitted") {
          count(row.company_id, 1);
          totals.submitted += 1;
        } else if (outcome === "failed") totals.failed += 1;
      } catch (error) {
        // Settings are missing or unreadable: nothing was sent, so it stays queued.
        ctx.logger.info("Studio submit held back", { generationId: row.id, error: errorText(error) });
      }
    }
  } finally {
    running = false;
  }
  return totals;
}

/** Reference problems found at send time: nothing was sent, so the row fails with a refund. */
const REFERENCE_ERRORS = ["unknown_asset", "wrong_client", "bad_request", "reference_too_large"];

/** Removes the provider's copy (Gemini: DELETE the interaction). Best effort: a failure is logged, never fails the row. */
async function cleanupJob(ctx: PluginContext, provider: GenerationProvider | null, row: GenerationRow): Promise<void> {
  if (!provider?.cleanup || !row.provider_job_id) return;
  try {
    await provider.cleanup(row.provider_job_id);
  } catch (error) {
    ctx.logger.warn("studio.provider_cleanup_failed", { generationId: row.id, provider: row.provider, error: errorText(error) });
  }
}

async function submit(ctx: PluginContext, runtime: Runtime, row: GenerationRow, provider: GenerationProvider, config: StudioConfig): Promise<"submitted" | "failed" | "waiting" | "skipped"> {
  // Survives a restart between the insert and its ledger row.
  await reserve(ctx, target(row), num(row.estimated_credits));
  // A row priced over its model's ceiling (written before the ceiling, or by hand) is never sent: claimed, failed and
  // refunded, like a reference problem. The reserve above is idempotent, so the refund always nets to zero.
  try {
    assertJobCeiling(row.model, num(row.estimated_credits));
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    const claimed = await ctx.db.execute(`UPDATE ${table(ctx, "generations")} SET status = 'submitting', updated_at = now() WHERE id = $1 AND status = 'queued'`, [row.id]);
    if (!claimed.rowCount) return "skipped";
    await fail(ctx, runtime, row, error.code, error.message, { refund: true });
    return "failed";
  }
  let body = typeof row.params === "string" ? (JSON.parse(row.params) as Record<string, unknown>) : (row.params as Record<string, unknown>);
  const references = storedReferenceIds(row.reference_asset_ids);
  let images: InlineImage[] | undefined;
  if (references.length > 0) {
    // Checked again and signed only now, before the claim: a missing setting leaves the row queued, as below. The
    // links live 30 min from here; the provider fetches them after this one submit call, however long the row queued.
    try {
      const refs = await referenceRows(ctx, row.company_id, rowScope(row), references, null);
      body = await withReferences(config, row.company_id, row.model, body, refs);
      if (findModel(row.model)?.refField === "inline") {
        // Gemini takes the bytes: read from this row's own company folder only, checked and capped before the claim.
        const bucket = await config.bucket();
        images = await readReferenceImages(row.company_id, refs, (key) => getObject(bucket, row.company_id, key));
      }
      if (refs.some((ref) => ref.kind === "audio")) assertJobCeiling(row.model, num(row.estimated_credits), true);
    } catch (error) {
      if (error instanceof StudioError && error.code === "over_job_ceiling") {
        const claimed = await ctx.db.execute(`UPDATE ${table(ctx, "generations")} SET status = 'submitting', updated_at = now() WHERE id = $1 AND status = 'queued'`, [row.id]);
        if (!claimed.rowCount) return "skipped";
        await fail(ctx, runtime, row, error.code, error.message, { refund: true });
        return "failed";
      }
      if (!(error instanceof StudioError) || !REFERENCE_ERRORS.includes(error.code)) throw error;
      // Claim first, so two workers can't both fail (and refund) the same row.
      const claimed = await ctx.db.execute(`UPDATE ${table(ctx, "generations")} SET status = 'submitting', updated_at = now() WHERE id = $1 AND status = 'queued'`, [row.id]);
      if (!claimed.rowCount) return "skipped";
      await fail(ctx, runtime, row, "reference_unavailable", error.message, { refund: true });
      return "failed";
    }
  }
  const claim = await ctx.db.execute(`UPDATE ${table(ctx, "generations")} SET status = 'submitting', updated_at = now() WHERE id = $1 AND status = 'queued'`, [row.id]);
  if (!claim.rowCount) return "skipped";
  row.status = "submitting";
  try {
    const jobId = images ? await provider.submit(row.model, body, images) : await provider.submit(row.model, body);
    await update(ctx, row, { status: "submitted", provider_job_id: jobId, submitted_at: new Date(runtime.now()).toISOString() });
    return "submitted";
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    // Gemini: a server error may have started the job, so it is never sent again; and its errors never touch the
    // Higgsfield balance or pause the company.
    const gemini = provider.key === "gemini";
    if (error.code === "unavailable" && !gemini && num(row.attempts) + 1 < MAX_RETRIES) {
      await update(ctx, row, { status: "queued", attempts: num(row.attempts) + 1, error_message: error.message });
      return "waiting";
    }
    if (error.code === "out_of_credits" && !gemini) {
      pausedUntil.set(row.company_id, runtime.now() + OUT_OF_CREDITS_PAUSE_MS);
      await markOutOfFunds(ctx, row.company_id, new Date(runtime.now()));
    }
    if (error.code === "unknown" || (gemini && error.code === "unavailable")) {
      await fail(ctx, runtime, row, "unknown_submission", "The provider didn't answer, so this may have started. It wasn't sent again, and its credits stay spent.", { refund: false });
    } else {
      await fail(ctx, runtime, row, error.code, error.message, { refund: true });
    }
    return "failed";
  }
}

/** True when the row left the in-flight set. */
async function poll(ctx: PluginContext, runtime: Runtime, row: GenerationRow, provider: GenerationProvider): Promise<boolean> {
  if (!row.provider_job_id) {
    await fail(ctx, runtime, row, "lost_submission", "No provider job id was saved. Its credits stay spent.", { refund: false });
    return true;
  }
  let state;
  try {
    state = provider.key === "gemini" ? await provider.status(row.provider_job_id, row.model) : await provider.status(row.provider_job_id);
  } catch (error) {
    if (error instanceof ProviderError && error.code === "rejected" && num(row.attempts) + 1 >= MAX_RETRIES) {
      await fail(ctx, runtime, row, "status_refused", error.message, { refund: false });
      return true;
    }
    await update(ctx, row, { attempts: num(row.attempts) + 1 });
    return false;
  }
  if (state.state === "failed") {
    // `charged: "maybe"` (Gemini background failed, cancelled, incomplete, no output): the credits stay spent.
    await fail(ctx, runtime, row, "provider_failed", state.message, { refund: state.charged !== "maybe" });
    await cleanupJob(ctx, provider, row);
    return true;
  }
  if (state.state === "pending") {
    const started = new Date(String(row.submitted_at ?? row.updated_at)).getTime();
    if (runtime.now() - started > JOB_TIMEOUT_MS) {
      await fail(ctx, runtime, row, "timed_out", "The provider hadn't finished after 2 hours. Its credits stay spent.", { refund: false });
      return true;
    }
    return false;
  }
  const url = state.urls[0];
  if (!url) {
    await fail(ctx, runtime, row, "no_output", "The provider finished but gave no file. Its credits stay spent.", { refund: false });
    return true;
  }
  await update(ctx, row, { status: "storing", output_url: url, actual_credits: state.credits, attempts: 0 });
  return true;
}

/**
 * What a finished job costs in the ledger: the provider's actual credits, else the estimate (null). For table-priced
 * models the actual is checked against the table, with one warn event `studio.seedance_price_check`:
 * no actual or under half the table keeps the table (`no_actual`, `unit_suspect`); 0.5x to 0.9x settles (`under`);
 * 0.9x to 1.1x settles quietly; over 1.1x settles (`drift`). The job already ran, so the ledger takes the real cost.
 */
export function settledCredits(ctx: PluginContext, row: Pick<GenerationRow, "id" | "model" | "estimated_credits" | "actual_credits"> & { provider?: string }): number | null {
  const actual = row.actual_credits == null ? null : num(row.actual_credits);
  // Gemini (plan "Typed outcome"): the usage cost only ever raises the charge; no usage keeps the estimate.
  if (row.provider === "gemini") return actual === null ? null : settleCredits(num(row.estimated_credits), actual);
  if (!isTablePriced(row.model)) return actual;
  const estimated = num(row.estimated_credits);
  const kind = actual === null ? "no_actual" : actual < 0.5 * estimated ? "unit_suspect" : actual < 0.9 * estimated ? "under" : actual > 1.1 * estimated ? "drift" : null;
  if (kind) ctx.logger.warn("studio.seedance_price_check", { kind, generationId: row.id, model: row.model, estimatedCredits: estimated, actualCredits: actual });
  return kind === "no_actual" || kind === "unit_suspect" ? null : actual;
}

async function store(ctx: PluginContext, runtime: Runtime, row: GenerationRow, config: StudioConfig, provider: GenerationProvider | null = null): Promise<boolean> {
  try {
    // A provider with its own output (Gemini) is read through it; its marker in output_url is never fetched as a URL.
    let items: Array<{ bytes: Uint8Array<ArrayBuffer>; mime: string; label?: string }>;
    if (provider?.fetchOutputs && row.provider_job_id) {
      items = await provider.fetchOutputs(row.provider_job_id, row.model);
      if (items.length === 0) throw new StudioError("The provider finished without a file Studio stores.", "no_output");
    } else {
      let bytes: Uint8Array<ArrayBuffer>;
      if (provider?.fetchOutput && row.provider_job_id) bytes = await provider.fetchOutput(row.provider_job_id, row.model);
      else if (isProviderMarker(row.output_url)) throw new StudioError("This result can only be read through its provider.", "no_output");
      else bytes = await runtime.download(String(row.output_url));
      const mime = sniffMime(bytes);
      if (!mime) throw new StudioError("The provider's file is not an image or video Studio stores.", "unsupported_type");
      items = [{ bytes, mime }];
    }
    const scope: ClientScope = scopeOfRow(row);
    const sticker = row.sticker === true;
    let cutOutNote: string | null = null;
    const baseName = row.name ?? row.prompt.slice(0, 80);
    // The primary output uses `row.id`; companion outputs (e.g. SVG preview or decomposed layers) use deterministic
    // `${row.id}-p<i>` ids so retries after a restart land on the exact same rows and keys.
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const mime = sniffMime(item.bytes);
      if (!mime) throw new StudioError("The provider's file is not an image or video Studio stores.", "unsupported_type");
      const assetId = i === 0 ? row.id : `${row.id}-p${i}`;
      const name = items.length > 1 && item.label ? `${baseName} (${item.label})`.slice(0, 200) : baseName;
      if (sticker && i === 0) {
        // Cut out first. A transient failure throws (the store retries); a permanent one keeps the provider's picture as
        // the result, untagged and visible, with a message, so the person still has what they paid for.
        let png: Uint8Array<ArrayBuffer> | null = null;
        try {
          png = await (runtime.matte ?? matteSticker)(item.bytes, row.id);
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          if (typeof code !== "string" || !PERMANENT_STICKER_CODES.has(code)) throw error;
          cutOutNote = `The cut-out failed: ${errorText(error)} Here is the original picture.`.slice(0, 500);
          ctx.logger.warn("Studio sticker cut-out failed for good", { generationId: row.id, code });
        }
        if (png) {
          // The provider's picture is kept, archived and out of the library; the cut-out is the generation's asset.
          const sourceId = `${row.id}-src`;
          await storeAsset(ctx, config, {
            id: sourceId, companyId: row.company_id, scope, clientName: row.client_name, projectId: row.project_id, issueId: row.issue_id, name: `${baseName} (source)`.slice(0, 200),
            source: "generated", sourceRef: `generation:${row.id}:source`, agentId: row.agent_id, userId: row.user_id, bytes: item.bytes, mime,
          });
          await ctx.db.execute(`UPDATE ${table(ctx, "assets")} SET status = 'archived', updated_at = now() WHERE company_id = $1 AND id = $2`, [row.company_id, sourceId]);
          await storeAsset(ctx, config, {
            id: assetId, companyId: row.company_id, scope, clientName: row.client_name, projectId: row.project_id, issueId: row.issue_id, name,
            source: "generated", sourceRef: `generation:${row.id}`, generationId: row.id, agentId: row.agent_id, userId: row.user_id, bytes: png, mime: "image/png", tags: [STICKER_TAG],
          });
          continue;
        }
      }
      await storeAsset(ctx, config, {
        id: assetId,
        companyId: row.company_id,
        scope,
        clientName: row.client_name,
        projectId: row.project_id,
        issueId: row.issue_id,
        name,
        source: "generated",
        sourceRef: i === 0 ? `generation:${row.id}` : `generation:${row.id}:part:${i}`,
        generationId: row.id,
        agentId: row.agent_id,
        userId: row.user_id,
        bytes: item.bytes,
        mime,
      });
    }
    // A Books bridge generation links its file to the book or pen name it was made for (idempotent on a retry).
    if (row.link_target_type && row.link_target_id) await addLink(ctx, row.company_id, row.id, row.link_target_type, row.link_target_id);
    const actual = settledCredits(ctx, row);
    if (actual !== null && actual !== num(row.estimated_credits)) await adjust(ctx, target(row), credits(actual - num(row.estimated_credits)));
    await update(ctx, row, { status: "succeeded", asset_id: row.id, finished_at: new Date(runtime.now()).toISOString(), error_message: cutOutNote, error_code: cutOutNote ? "sticker_cutout_failed" : null });
    await cleanupJob(ctx, provider, row);
    await reportIfGroupDone(ctx, row);
    return true;
  } catch (error) {
    const attempts = num(row.attempts) + 1;
    // Raw text (SQL, params, CDN errors) goes to the log only; the row's message is shown to the user.
    ctx.logger.warn("Studio result not saved", { generationId: row.id, attempts, error: errorText(error) });
    if (attempts >= MAX_STORE_ATTEMPTS) {
      await fail(ctx, runtime, row, "store_failed", "The file was made but couldn't be saved. Its credits stay spent.", { refund: false });
      await cleanupJob(ctx, provider, row);
    } else {
      await update(ctx, row, { attempts, error_message: "Saving the file failed; trying again." });
    }
    return false;
  }
}
