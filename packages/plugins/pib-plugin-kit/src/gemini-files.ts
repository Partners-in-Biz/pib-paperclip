/**
 * Gemini Files API + Interactions API for plugin jobs (PAR-16199 plan rev 4, Approach 1; T1 = PAR-17394).
 *
 * - Bytes go out with the worker's native `fetch`, never `ctx.http.fetch` (it stringifies binary bodies:
 *   `sdk/src/worker-rpc-host.ts:650-652`). Native fetch skips the host SSRF filter, so this module guards itself:
 *   every request uses `redirect: "error"`, and the resumable upload URL Google hands back must be `https:` on
 *   `generativelanguage.googleapis.com` before any byte is sent.
 * - The key goes in the `x-goog-api-key` header only. No log line or error carries the key, a URL (or its query),
 *   a header, the prompt, a file name, a file uri or output text: only constant text, HTTP statuses, Google's
 *   upper-case error status and numbers.
 * - A file or interaction of our own that answers 403 or 404 is gone (T0, PAR-17252: a deleted file answers 403).
 * - Outcomes follow Studio's typing (`plugin-studio/src/gemini/client.ts`): `charged: "no"` only for a refusal
 *   Google did not bill (400, 401, 403, 404, 429 on create); everything we cannot prove is `"maybe"`.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";

export const GEMINI_HOST = "generativelanguage.googleapis.com";
export const GEMINI_BASE_URL = `https://${GEMINI_HOST}`;
export const GEMINI_FILES_API_REVISION = "2026-05-20";
/** Own uploads are swept once they are older than this (plan: sweeper every 10 min, residual window ~20 min). */
export const GEMINI_SWEEP_AGE_MS = 10 * 60_000;
export const GEMINI_CANARY_MODEL = "gemini-4-neon";
export const GEMINI_CANARY_TTL_MS = 60 * 60_000;

const DEFAULT_CALL_MS = 60_000;
const DEFAULT_POLL_MS = 2_000;
const MAX_SWEEP_PAGES = 50;

export type GeminiFetch = (url: string, init: RequestInit) => Promise<Response>;
/** Structured log hook. Fields are numbers and constant codes only. */
export type GeminiFilesLog = (event: string, fields: Record<string, string | number | boolean | null>) => void;

export interface GeminiConn {
  apiKey: string;
  fetchImpl?: GeminiFetch;
  log?: GeminiFilesLog;
  /** Per-request budget (default 60 s), cut further by `deadline` where one is given. */
  timeoutMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export type GeminiFilesErrorCode =
  | "bad_input"
  | "deadline"
  | "http_error"
  | "network"
  | "timeout"
  | "bad_body"
  | "upload_url_rejected"
  | "file_failed"
  | "file_gone";

/** Every throw from this module. The message is constant text plus an HTTP status at most. */
export class GeminiFilesError extends Error {
  constructor(
    readonly code: GeminiFilesErrorCode,
    message: string,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = "GeminiFilesError";
  }
}

type Raw =
  | { kind: "answer"; status: number; text: string; headers: Headers }
  | { kind: "timeout" }
  | { kind: "network"; name: string };

const nowOf = (conn: GeminiConn) => (conn.now ?? Date.now)();

function keyHeaders(apiKey: string, json: boolean): Record<string, string> {
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new GeminiFilesError("bad_input", "No Gemini key was given.");
  return { "x-goog-api-key": apiKey, "Api-Revision": GEMINI_FILES_API_REVISION, ...(json ? { "Content-Type": "application/json" } : {}) };
}

/** Budget for one request: the call budget, cut to the deadline. Throws when the deadline has passed. */
function budget(conn: GeminiConn, deadline?: number, callMs?: number): number {
  const ms = callMs ?? conn.timeoutMs ?? DEFAULT_CALL_MS;
  if (deadline === undefined) return ms;
  const left = deadline - nowOf(conn);
  if (left <= 0) throw new GeminiFilesError("deadline", "The Gemini step ran out of time.");
  return Math.min(ms, left);
}

/** One request, `redirect: "error"`, with a hard budget that holds even for a fetch that ignores its signal. */
async function call(conn: GeminiConn, url: string, init: RequestInit, timeoutMs: number): Promise<Raw> {
  const fetchImpl = conn.fetchImpl ?? fetch;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Raw>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: "timeout" });
    }, timeoutMs);
  });
  const work = (async (): Promise<Raw> => {
    const res = await fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
    return { kind: "answer", status: res.status, text: await res.text(), headers: res.headers };
  })();
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } catch (error) {
    if (controller.signal.aborted) return { kind: "timeout" };
    // Only the error's class name: its message can echo the URL or a header.
    const name = (error as { name?: unknown })?.name;
    return { kind: "network", name: typeof name === "string" && /^[A-Za-z]{1,40}$/.test(name) ? name : "Error" };
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Google's `error.status` (e.g. `PERMISSION_DENIED`) when it is plain upper-case words; nothing else is kept. */
function googleStatus(text: string): string | null {
  const status = (parseJson(text) as { error?: { status?: unknown } } | undefined)?.error?.status;
  return typeof status === "string" && /^[A-Z_]{1,40}$/.test(status) ? status : null;
}

/** Turns a non-answer or non-2xx into a constant-text error. */
function failRaw(raw: Raw, what: string): GeminiFilesError {
  if (raw.kind === "timeout") return new GeminiFilesError("timeout", `Gemini ${what} timed out.`);
  if (raw.kind === "network") return new GeminiFilesError("network", `Gemini ${what} failed (${raw.name}).`);
  return new GeminiFilesError("http_error", `Gemini ${what} failed (HTTP ${raw.status}).`, raw.status);
}

const ok2xx = (raw: Raw): raw is Extract<Raw, { kind: "answer" }> => raw.kind === "answer" && raw.status >= 200 && raw.status < 300;
const goneStatus = (raw: Raw) => raw.kind === "answer" && (raw.status === 403 || raw.status === 404);

// ---------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------

const FILE_NAME = /^files\/[a-z0-9-]{1,64}$/;
const DISPLAY_NAME = /^pib-[a-z0-9-]{1,120}$/;
const MIME = /^[a-z]+\/[a-z0-9.+-]{1,80}$/;

/** `pib-<plugin>-<companyId first 8>-<uuid>`: never a person, client or file name (plan Approach 1). */
export function geminiFileDisplayName(plugin: string, companyId: string, id: string = randomUUID()): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "");
  const name = `pib-${clean(plugin)}-${clean(companyId).slice(0, 8)}-${clean(id)}`;
  if (!DISPLAY_NAME.test(name)) throw new GeminiFilesError("bad_input", "Not a valid Gemini upload name.");
  return name;
}

/** The prefix a plugin sweeps for one company: matches `geminiFileDisplayName(plugin, companyId)`. */
export function geminiFilePrefix(plugin: string, companyId: string): string {
  return geminiFileDisplayName(plugin, companyId, "x").slice(0, -1);
}

export interface GeminiFile {
  /** `files/<id>`: the handle for GET and DELETE. Not logged. */
  name: string;
  /** The uri a part points at. Not logged. */
  uri: string;
  mimeType: string;
}

export interface UploadGeminiFileOptions extends GeminiConn {
  /** Sent as is: the same object reaches fetch, never copied. */
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
  /** From `geminiFileDisplayName`. */
  displayName: string;
  /** Absolute epoch ms: the upload and the `ACTIVE` poll stop here. */
  deadline: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A checked upload session URL, or null. */
function uploadUrlOk(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname === GEMINI_HOST && !u.username && !u.password && (u.port === "" || u.port === "443") ? u.href : null;
  } catch {
    return null;
  }
}

function toFile(body: unknown): (GeminiFile & { state: string | null }) | null {
  const rec = (body as { file?: unknown } | null)?.file ?? body;
  if (!rec || typeof rec !== "object") return null;
  const f = rec as { name?: unknown; uri?: unknown; mimeType?: unknown; state?: unknown };
  if (typeof f.name !== "string" || !FILE_NAME.test(f.name) || typeof f.uri !== "string" || !f.uri) return null;
  return { name: f.name, uri: f.uri, mimeType: typeof f.mimeType === "string" ? f.mimeType : "", state: typeof f.state === "string" ? f.state : null };
}

function fileUrl(name: string): string {
  if (!FILE_NAME.test(name)) throw new GeminiFilesError("bad_input", "Not a Gemini file handle.");
  return `${GEMINI_BASE_URL}/v1beta/${name}`;
}

/** Resumable upload (start, then `upload, finalize`), then a poll bounded by `deadline` until the file is `ACTIVE`. */
export async function uploadGeminiFile(opts: UploadGeminiFileOptions): Promise<GeminiFile> {
  const { bytes, mimeType, displayName, deadline } = opts;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new GeminiFilesError("bad_input", "Nothing to upload.");
  if (!MIME.test(mimeType)) throw new GeminiFilesError("bad_input", "Not a valid file type.");
  if (!DISPLAY_NAME.test(displayName)) throw new GeminiFilesError("bad_input", "Not a valid Gemini upload name.");
  const started = nowOf(opts);
  const start = await call(
    opts,
    `${GEMINI_BASE_URL}/upload/v1beta/files`,
    {
      method: "POST",
      headers: {
        ...keyHeaders(opts.apiKey, true),
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
        "X-Goog-Upload-Header-Content-Type": mimeType,
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
    },
    budget(opts, deadline),
  );
  if (!ok2xx(start)) throw failRaw(start, "upload start");
  const uploadUrl = uploadUrlOk(start.headers.get("x-goog-upload-url"));
  if (!uploadUrl) {
    opts.log?.("gemini.files.upload_url_rejected", { httpStatus: start.status });
    throw new GeminiFilesError("upload_url_rejected", "Gemini returned an upload address that is not Google's; nothing was sent.");
  }
  const finish = await call(
    opts,
    uploadUrl,
    { method: "POST", headers: { "Content-Length": String(bytes.byteLength), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" }, body: bytes },
    budget(opts, deadline),
  );
  if (!ok2xx(finish)) throw failRaw(finish, "upload");
  const file = toFile(parseJson(finish.text));
  if (!file) throw new GeminiFilesError("bad_body", "Gemini sent back an upload answer we can't read.");
  const result: GeminiFile = { name: file.name, uri: file.uri, mimeType: file.mimeType || mimeType };
  try {
    await waitActive(opts, file.name, file.state, deadline);
  } catch (error) {
    // Do not leave a half-ready file behind; the sweeper is the backup.
    await deleteGeminiFile(opts, file.name);
    throw error;
  }
  opts.log?.("gemini.files.uploaded", { bytes: bytes.byteLength, ms: nowOf(opts) - started });
  return result;
}

async function waitActive(opts: UploadGeminiFileOptions, name: string, first: string | null, deadline: number): Promise<void> {
  const sleep = opts.sleep ?? defaultSleep;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  let state: string | null = first;
  while (state !== "ACTIVE") {
    if (state === "FAILED") throw new GeminiFilesError("file_failed", "Gemini could not process the file.");
    if (nowOf(opts) + pollMs >= deadline) throw new GeminiFilesError("deadline", "The file was not ready at Gemini in time.");
    await sleep(pollMs);
    const read = await geminiFileState(opts, name, deadline);
    if (read === "gone") throw new GeminiFilesError("file_gone", "The file is gone at Gemini.");
    state = read;
  }
}

/** The file's `state` (`PROCESSING`, `ACTIVE`, `FAILED`), or `"gone"` on 403/404. Throws on any other answer. */
export async function geminiFileState(conn: GeminiConn, name: string, deadline?: number): Promise<string | "gone"> {
  const raw = await call(conn, fileUrl(name), { method: "GET", headers: keyHeaders(conn.apiKey, false) }, budget(conn, deadline));
  if (goneStatus(raw)) return "gone";
  if (!ok2xx(raw)) throw failRaw(raw, "file read");
  const file = toFile(parseJson(raw.text));
  if (!file?.state) throw new GeminiFilesError("bad_body", "Gemini sent back a file answer we can't read.");
  return file.state;
}

/** Deletes one of our files. 2xx, 403 and 404 all mean gone. Never throws. */
export async function deleteGeminiFile(conn: GeminiConn, name: string): Promise<{ gone: boolean; httpStatus: number | null }> {
  let raw: Raw;
  try {
    raw = await call(conn, fileUrl(name), { method: "DELETE", headers: keyHeaders(conn.apiKey, false) }, budget(conn, undefined, Math.min(conn.timeoutMs ?? 20_000, 20_000)));
  } catch {
    raw = { kind: "network", name: "Error" };
  }
  const httpStatus = raw.kind === "answer" ? raw.status : null;
  const gone = ok2xx(raw) || goneStatus(raw);
  if (!gone) conn.log?.("gemini.files.delete_failed", { httpStatus, reason: raw.kind });
  return { gone, httpStatus };
}

/**
 * Uploads, runs `fn`, and deletes the file in `finally`: on success, on a throw, and when `fn` runs past `deadline`
 * (then this throws `deadline`; `fn` may still be running, but the file is already being deleted).
 */
export async function withGeminiFile<T>(opts: UploadGeminiFileOptions, fn: (file: GeminiFile) => Promise<T>): Promise<T> {
  const file = await uploadGeminiFile(opts);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const left = Math.max(0, opts.deadline - nowOf(opts));
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new GeminiFilesError("deadline", "The Gemini step ran out of time.")), left);
    });
    const work = fn(file);
    work.catch(() => undefined);
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    await deleteGeminiFile(opts, file.name);
  }
}

export interface SweepGeminiFilesOptions extends GeminiConn {
  /** Own prefix (`geminiFilePrefix`). Only files whose display name starts with it are touched. */
  prefix: string;
  olderThanMs?: number;
  /** Absolute epoch ms: listing and deleting stop here (`complete: false`); the next run picks up the rest. */
  deadline?: number;
}

export interface SweepResult {
  listed: number;
  deleted: number;
  failed: number;
  pages: number;
  /** False when a list page failed: the files on earlier pages were still swept. */
  complete: boolean;
}

/** Lists every page (follows `nextPageToken`), then deletes own-prefix files older than `olderThanMs` (10 min). */
export async function sweepGeminiFiles(opts: SweepGeminiFilesOptions): Promise<SweepResult> {
  if (!/^pib-[a-z0-9-]{2,120}$/.test(opts.prefix)) throw new GeminiFilesError("bad_input", "Not a valid sweep prefix.");
  const cutoff = nowOf(opts) - (opts.olderThanMs ?? GEMINI_SWEEP_AGE_MS);
  const stale: string[] = [];
  let listed = 0;
  let pages = 0;
  let complete = true;
  let pageToken = "";
  const timeLeft = () => opts.deadline === undefined || opts.deadline - nowOf(opts) > 0;
  do {
    if (!timeLeft()) {
      complete = false;
      break;
    }
    const query = new URLSearchParams({ pageSize: "100", ...(pageToken ? { pageToken } : {}) });
    const raw = await call(opts, `${GEMINI_BASE_URL}/v1beta/files?${query}`, { method: "GET", headers: keyHeaders(opts.apiKey, false) }, Math.max(1, Math.min(budget(opts), (opts.deadline ?? Infinity) - nowOf(opts))));
    const body = ok2xx(raw) ? (parseJson(raw.text) as { files?: unknown; nextPageToken?: unknown } | undefined) : undefined;
    if (!body || typeof body !== "object") {
      opts.log?.("gemini.files.sweep_list_failed", { httpStatus: raw.kind === "answer" ? raw.status : null, reason: raw.kind, pages });
      complete = false;
      break;
    }
    pages += 1;
    for (const item of Array.isArray(body.files) ? body.files : []) {
      listed += 1;
      const f = item as { name?: unknown; displayName?: unknown; createTime?: unknown };
      if (typeof f.name !== "string" || !FILE_NAME.test(f.name)) continue;
      if (typeof f.displayName !== "string" || !f.displayName.startsWith(opts.prefix)) continue;
      const created = typeof f.createTime === "string" ? Date.parse(f.createTime) : NaN;
      if (!Number.isFinite(created) || created > cutoff) continue;
      stale.push(f.name);
    }
    pageToken = typeof body.nextPageToken === "string" ? body.nextPageToken : "";
    if (pageToken && pages >= MAX_SWEEP_PAGES) {
      complete = false;
      break;
    }
  } while (pageToken);
  let deleted = 0;
  let tried = 0;
  for (const name of stale) {
    if (!timeLeft()) {
      complete = false;
      break;
    }
    tried += 1;
    if ((await deleteGeminiFile(opts, name)).gone) deleted += 1;
  }
  const result = { listed, deleted, failed: tried - deleted, pages, complete };
  opts.log?.("gemini.files.swept", { ...result });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------------------------------------------

export const GEMINI_INTERACTIONS_ENDPOINT = `${GEMINI_BASE_URL}/v1beta/interactions`;

export interface GeminiUsage {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
}

export interface GeminiInteractOptions extends GeminiConn {
  model: string;
  /** Parts (`documentPart`, `audioPart`, `{type:"text"}`). Never logged. */
  input: unknown;
  /** The JSON schema for a JSON answer; omitted = plain text. */
  responseSchema?: Record<string, unknown>;
  /** Hard output + thinking limit (they share it). The same number sizes the spend reservation. */
  maxOutputTokens: number;
  thinking?: "minimal" | "low" | "medium" | "high";
}

export type GeminiCallCode =
  | "bad_request"
  | "provider_auth"
  | "provider_refused"
  | "not_found"
  | "rate_limited"
  | "provider_error"
  | "provider_timeout"
  | "provider_unknown"
  | "bad_body"
  | "no_output"
  | "incomplete"
  | "job_failed";

export type GeminiCallFailure = { ok: false; charged: "no" | "maybe"; httpStatus: number | null; code: GeminiCallCode; message: string; usage: GeminiUsage | null; ms: number };
export type GeminiInteractOutcome = { ok: true; httpStatus: number; text: string; usage: GeminiUsage | null; ms: number } | GeminiCallFailure;
export type GeminiStartOutcome = { ok: true; httpStatus: number; id: string; ms: number } | GeminiCallFailure;

const NOT_CHARGED: Record<number, { code: GeminiCallCode; message: string }> = {
  400: { code: "bad_request", message: "Gemini could not read this request. Nothing was charged." },
  401: { code: "provider_auth", message: "Gemini rejected the key. Nothing was charged." },
  403: { code: "provider_refused", message: "Gemini refused this request (key permission or content policy). Nothing was charged." },
  404: { code: "not_found", message: "Gemini does not know this model. Nothing was charged." },
  429: { code: "rate_limited", message: "Gemini is rate limited or out of quota. Nothing was charged." },
};

const MODEL = /^[a-z0-9][a-z0-9.-]{1,60}$/;
const INTERACTION_ID = /^[A-Za-z0-9_.-]{1,200}$/;

function readUsage(body: unknown): GeminiUsage | null {
  const u = (body as { usage?: unknown } | null)?.usage as Record<string, unknown> | undefined;
  if (!u || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  if (typeof u.total_input_tokens !== "number" && typeof u.total_output_tokens !== "number") return null;
  return { inputTokens: n(u.total_input_tokens), outputTokens: n(u.total_output_tokens), thoughtTokens: n(u.total_thought_tokens) };
}

/** Text of the last `model_output` step that has text, its text blocks joined. Null when there is none. */
export function geminiOutputText(body: unknown): string | null {
  const steps = (body as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return null;
  let found: string | null = null;
  for (const step of steps) {
    const rec = step as { type?: unknown; content?: unknown } | null;
    if (rec?.type !== "model_output" || !Array.isArray(rec.content)) continue;
    const text = rec.content.map((b) => ((b as { type?: unknown; text?: unknown })?.type === "text" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("");
    if (text) found = text;
  }
  return found;
}

function createBody(opts: GeminiInteractOptions, background: boolean): string {
  if (!MODEL.test(opts.model)) throw new GeminiFilesError("bad_input", "Not a Gemini model id.");
  if (!Number.isSafeInteger(opts.maxOutputTokens) || opts.maxOutputTokens < 1) throw new GeminiFilesError("bad_input", "maxOutputTokens must be a positive whole number.");
  return JSON.stringify({
    model: opts.model,
    input: opts.input,
    // Background needs a stored interaction (Google answers 400 otherwise); blocking calls keep nothing.
    ...(background ? { background: true, store: true } : { store: false }),
    ...(opts.responseSchema ? { response_format: { type: "text", mime_type: "application/json", schema: opts.responseSchema } } : {}),
    generation_config: { max_output_tokens: opts.maxOutputTokens, ...(opts.thinking ? { thinking_level: opts.thinking } : {}) },
  });
}

/** Posts a create and maps the HTTP side of the outcome. `body` is the parsed answer on a 2xx. */
async function postCreate(opts: GeminiInteractOptions, background: boolean, event: string): Promise<{ fail: GeminiCallFailure } | { status: number; body: unknown; ms: number; fail: null }> {
  const started = nowOf(opts);
  const ms = () => nowOf(opts) - started;
  const raw = await call(opts, GEMINI_INTERACTIONS_ENDPOINT, { method: "POST", headers: keyHeaders(opts.apiKey, true), body: createBody(opts, background) }, budget(opts));
  const fail = (charged: "no" | "maybe", httpStatus: number | null, code: GeminiCallCode, message: string, google: string | null = null): { fail: GeminiCallFailure } => {
    opts.log?.(event, { model: opts.model, httpStatus, code, charged, google, ms: ms() });
    return { fail: { ok: false, charged, httpStatus, code, message, usage: null, ms: ms() } };
  };
  if (raw.kind === "timeout") return fail("maybe", null, "provider_timeout", "Gemini did not answer in time; it may still have been charged.");
  if (raw.kind === "network") return fail("maybe", null, "provider_unknown", `Gemini could not be reached (${raw.name}); it may still have been charged.`);
  if (raw.status < 200 || raw.status >= 300) {
    const refused = NOT_CHARGED[raw.status];
    if (refused) return fail("no", raw.status, refused.code, refused.message, googleStatus(raw.text));
    return fail("maybe", raw.status, "provider_error", `Gemini failed (HTTP ${raw.status}); it may still have been charged.`, googleStatus(raw.text));
  }
  const body = parseJson(raw.text);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("maybe", raw.status, "bad_body", "Gemini sent back something we can't read; it may still have been charged.");
  return { status: raw.status, body, ms: ms(), fail: null };
}

/** One blocking call (`store: false`). Never throws for a provider answer; input errors throw `bad_input`. */
export async function geminiInteract(opts: GeminiInteractOptions): Promise<GeminiInteractOutcome> {
  const res = await postCreate(opts, false, "gemini.interact.failed");
  if (res.fail) return res.fail;
  const usage = readUsage(res.body);
  const status = (res.body as { status?: unknown }).status;
  const failed = (code: GeminiCallCode, message: string): GeminiCallFailure => {
    opts.log?.("gemini.interact.failed", { model: opts.model, httpStatus: res.status, code, charged: "maybe", google: null, ms: res.ms });
    return { ok: false, charged: "maybe", httpStatus: res.status, code, message, usage, ms: res.ms };
  };
  if (status === "failed" || status === "cancelled") return failed("job_failed", `Gemini stopped this call (${status}); it may still have been charged.`);
  if (status === "incomplete") return failed("incomplete", "Gemini cut the answer short (output limit); it was still charged.");
  const text = geminiOutputText(res.body);
  if (!text) return failed("no_output", "Gemini answered without a result; it may still have been charged.");
  return { ok: true, httpStatus: res.status, text, usage, ms: res.ms };
}

/** Starts a background interaction (`background: true`, `store: true`). Returns its id; never throws for an answer. */
export async function geminiStartBackground(opts: GeminiInteractOptions): Promise<GeminiStartOutcome> {
  const res = await postCreate(opts, true, "gemini.background.start_failed");
  if (res.fail) return res.fail;
  const rec = res.body as { id?: unknown; status?: unknown };
  const bad = (code: GeminiCallCode, message: string): GeminiCallFailure => {
    opts.log?.("gemini.background.start_failed", { model: opts.model, httpStatus: res.status, code, charged: "maybe", google: null, ms: res.ms });
    return { ok: false, charged: "maybe", httpStatus: res.status, code, message, usage: readUsage(res.body), ms: res.ms };
  };
  if (rec.status === "failed" || rec.status === "cancelled") return bad("job_failed", `Gemini stopped this job (${rec.status}); it may still have been charged.`);
  if (typeof rec.id !== "string" || !INTERACTION_ID.test(rec.id)) return bad("bad_body", "Gemini did not return a job id; it may still have been charged.");
  return { ok: true, httpStatus: res.status, id: rec.id, ms: res.ms };
}

export type GeminiBackgroundState =
  | { state: "running" }
  | { state: "done"; text: string; usage: GeminiUsage | null }
  | { state: "failed"; charged: "maybe"; code: GeminiCallCode; message: string; usage: GeminiUsage | null };

/** What a read background interaction means, as Studio's `backgroundState`. Every failure is "maybe". */
export function geminiBackgroundState(body: unknown): GeminiBackgroundState {
  const status = (body as { status?: unknown } | null)?.status;
  const usage = readUsage(body);
  if (status === "in_progress") return { state: "running" };
  if (status === "completed") {
    const text = geminiOutputText(body);
    if (text) return { state: "done", text, usage };
    return { state: "failed", charged: "maybe", code: "no_output", message: "Gemini finished without a result; it may still have been charged.", usage };
  }
  if (status === "incomplete") return { state: "failed", charged: "maybe", code: "incomplete", message: "Gemini cut the job short (output limit); it was still charged.", usage };
  const shown = typeof status === "string" && /^[a-z_]{1,20}$/.test(status) ? status : "unknown status";
  return { state: "failed", charged: "maybe", code: "job_failed", message: `Gemini stopped this job (${shown}); it may still have been charged.`, usage };
}

function interactionUrl(id: string): string {
  if (!INTERACTION_ID.test(id)) throw new GeminiFilesError("bad_input", "Not a Gemini interaction id.");
  return `${GEMINI_INTERACTIONS_ENDPOINT}/${encodeURIComponent(id)}`;
}

/** Reads a background interaction. Throws `GeminiFilesError` on any failed read: the job's state is then unknown. */
export async function geminiReadBackground(conn: GeminiConn, id: string): Promise<GeminiBackgroundState> {
  const raw = await call(conn, interactionUrl(id), { method: "GET", headers: keyHeaders(conn.apiKey, false) }, budget(conn));
  if (!ok2xx(raw)) throw failRaw(raw, "job read");
  const body = parseJson(raw.text);
  if (!body || typeof body !== "object") throw new GeminiFilesError("bad_body", "Gemini sent back a job answer we can't read.", raw.status);
  return geminiBackgroundState(body);
}

/** Deletes a stored interaction. 2xx, 403 and 404 mean gone. Never throws. */
export async function geminiDeleteInteraction(conn: GeminiConn, id: string): Promise<{ gone: boolean; httpStatus: number | null }> {
  let raw: Raw;
  try {
    raw = await call(conn, interactionUrl(id), { method: "DELETE", headers: keyHeaders(conn.apiKey, false) }, budget(conn, undefined, Math.min(conn.timeoutMs ?? 20_000, 20_000)));
  } catch {
    raw = { kind: "network", name: "Error" };
  }
  const httpStatus = raw.kind === "answer" ? raw.status : null;
  const gone = ok2xx(raw) || goneStatus(raw);
  if (!gone) conn.log?.("gemini.background.delete_failed", { httpStatus, reason: raw.kind });
  return { gone, httpStatus };
}

// ---------------------------------------------------------------------------------------------------------------
// Paid-tier canary (plan R5)
// ---------------------------------------------------------------------------------------------------------------

const CANARY_NAMESPACE = "gemini-files-canary";

/**
 * True only when a 1-token `gemini-4-neon` call with this key answers HTTP 200 (Neon has no Free tier, so a 200 means
 * the key bills; T0 saw status `incomplete`, which is fine: only the HTTP status counts). The result, pass or fail, is
 * cached for 1 h in instance plugin state under a hash of the key. Any throw, unreadable cache or non-200 is false:
 * no content may be sent.
 */
export async function paidTierCanary(ctx: Pick<PluginContext, "state">, apiKey: string, conn: Omit<GeminiConn, "apiKey"> = {}): Promise<boolean> {
  const now = (conn.now ?? Date.now)();
  let slot: { scopeKind: "instance"; namespace: string; stateKey: string };
  try {
    slot = { scopeKind: "instance", namespace: CANARY_NAMESPACE, stateKey: `key:${createHash("sha256").update(keyHeaders(apiKey, false)["x-goog-api-key"]).digest("hex").slice(0, 16)}` };
  } catch {
    return false;
  }
  try {
    const saved = (await ctx.state.get(slot)) as { paid?: unknown; at?: unknown } | null | undefined;
    if (saved && typeof saved.paid === "boolean" && typeof saved.at === "number" && now - saved.at >= 0 && now - saved.at < GEMINI_CANARY_TTL_MS) return saved.paid;
  } catch {
    conn.log?.("gemini.canary.state_unreadable", {});
    return false;
  }
  let paid = false;
  let httpStatus: number | null = null;
  try {
    const raw = await call(
      { ...conn, apiKey },
      GEMINI_INTERACTIONS_ENDPOINT,
      { method: "POST", headers: keyHeaders(apiKey, true), body: JSON.stringify({ model: GEMINI_CANARY_MODEL, input: "Reply with OK.", store: false, generation_config: { max_output_tokens: 1 } }) },
      Math.min(conn.timeoutMs ?? 20_000, 20_000),
    );
    httpStatus = raw.kind === "answer" ? raw.status : null;
    paid = httpStatus === 200;
  } catch {
    paid = false;
  }
  if (!paid) conn.log?.("gemini.canary.not_paid", { httpStatus });
  try {
    await ctx.state.set(slot, { paid, at: now });
  } catch {
    // The answer still holds for this call; the next one checks again.
  }
  return paid;
}

// ---------------------------------------------------------------------------------------------------------------
// Part builders
// ---------------------------------------------------------------------------------------------------------------

export type DocumentLayer = "page_text" | "page_image";

export interface DocumentPartOptions {
  startPage?: number;
  endPage?: number;
  layers?: DocumentLayer[];
  resolution?: "low" | "medium" | "high";
}

/** A Files API document part with `processing.page_options` (document-processing.md; T0 shape). */
export function documentPart(uri: string, mimeType: string, opts: DocumentPartOptions = {}): Record<string, unknown> {
  const page = (n: number | undefined) => {
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw new GeminiFilesError("bad_input", "Page numbers start at 1.");
    return n;
  };
  const start = page(opts.startPage);
  const end = page(opts.endPage);
  if (start !== undefined && end !== undefined && end < start) throw new GeminiFilesError("bad_input", "The end page is before the start page.");
  const pageOptions: Record<string, unknown> = {
    ...(start !== undefined ? { start_page: start } : {}),
    ...(end !== undefined ? { end_page: end } : {}),
    ...(opts.layers?.length ? { content_layers: [...new Set(opts.layers)] } : {}),
  };
  return {
    type: "document",
    uri,
    mime_type: mimeType,
    ...(opts.resolution ? { resolution: opts.resolution } : {}),
    ...(Object.keys(pageOptions).length ? { processing: { type: "static", page_options: pageOptions } } : {}),
  };
}

/** A Files API audio part. */
export function audioPart(uri: string, mimeType: string): Record<string, unknown> {
  return { type: "audio", uri, mime_type: mimeType };
}
