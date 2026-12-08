/**
 * Google Gemini Interactions API client (PAR-16129, plan PAR-16114 T1: "Request contract" and "Typed outcome").
 *
 * - Create: `POST https://generativelanguage.googleapis.com/v1beta/interactions`. Read: `GET …/interactions/{id}`.
 *   Delete: `DELETE …/interactions/{id}`. Every call sends `x-goog-api-key` and `Api-Revision: 2026-05-20` headers.
 *   The key goes in the header only, never in a `?key=` query (Google's Omni sample uses the query; we don't).
 * - `create` never throws for a provider answer. It returns a typed outcome, and the outcome is the only place that
 *   decides whether a failed call may be refunded: `charged: "no"` is a refusal Google did not bill (400, 401, 403,
 *   404, 429 on create); `"maybe"` is everything we cannot prove (5xx, timeout, network error, a 200 we can't use,
 *   `incomplete`, background `failed`/`cancelled`). "Maybe" keeps its Studio credits, so the USD 30 cap counts high.
 * - `get` throws on any error: a failed status read says nothing about the job, so the caller retries (generation.ts
 *   `poll()`).
 * - `remove` is best effort: it logs and returns, never throws.
 * - No message or log line carries the key, a URL query, a header, the prompt or base64 data. Only constant text, the
 *   HTTP status and Google's upper-case error status (e.g. `INVALID_ARGUMENT`) are kept.
 * - The key is passed per call (resolved by `StudioConfig.geminiKey()`) and never kept in a module variable.
 * - `PIB_STUDIO_FAKE_PROVIDER=1`: `geminiClientFor` returns the fake in `fake.ts`, which never calls fetch.
 */
import type { StudioConfig } from "../config.js";
import { fakeProviderOn } from "../provider.js";
import { fakeGeminiClient } from "./fake.js";

export const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
export const GEMINI_API_REVISION = "2026-05-20";
/** Default budget per call, body read included. Callers inside a 30 s RPC (music, voiceover, write) pass their own. */
export const GEMINI_DEFAULT_TIMEOUT_MS = 60_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
/** Structured log hook. Fields are numbers and constant codes only. */
export type GeminiLog = (event: string, fields: Record<string, string | number | null>) => void;

export interface GeminiConnection {
  apiKey: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  log?: GeminiLog;
}

export type GeminiOutputType = "image" | "video" | "audio" | "text";

/** A create body. `background: true` (image, video) needs `store` left on; unary calls send `store: false`. */
export interface GeminiCreateBody {
  model: string;
  input: unknown;
  background?: boolean;
  store?: boolean;
  response_format?: { type: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface GeminiInteraction {
  id: string | null;
  status: string | null;
  /** The parsed JSON answer, for `geminiOutput` and `price.ts` `usageCost`. */
  body: unknown;
}

export type GeminiErrorCode =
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

export type GeminiFailure = { ok: false; charged: "no" | "maybe"; httpStatus: number | null; code: GeminiErrorCode; message: string; ms: number };
export type GeminiOutcome = { ok: true; httpStatus: number; interaction: GeminiInteraction; ms: number } | GeminiFailure;

/** A status read failed: the job's state is unknown. Carries no key, URL or body. */
export class GeminiReadError extends Error {
  constructor(message: string, readonly httpStatus: number | null) {
    super(message);
    this.name = "GeminiReadError";
  }
}

export interface GeminiClient {
  readonly fake: boolean;
  /** `expect` is the output a unary call must return (default: `response_format.type`, else text). */
  create(body: GeminiCreateBody, options?: { expect?: GeminiOutputType; timeoutMs?: number }): Promise<GeminiOutcome>;
  get(id: string): Promise<GeminiInteraction>;
  remove(id: string): Promise<{ ok: boolean; httpStatus: number | null }>;
}

/** Statuses Google refuses on create before it bills, with the text a person sees. */
const NOT_CHARGED: Record<number, { code: GeminiErrorCode; message: string }> = {
  400: { code: "bad_request", message: "Gemini could not read this request. Check the prompt and settings." },
  401: { code: "provider_auth", message: "Gemini rejected the key: check \"Google Gemini\" in Studio's plugin settings." },
  403: { code: "provider_refused", message: "Gemini refused this request (key permission or content policy). Nothing was charged." },
  404: { code: "not_found", message: "Gemini does not know this model. Nothing was charged." },
  429: { code: "rate_limited", message: "Gemini is rate limited or out of quota. Try again in a minute." },
};

const ID_PATTERN = /^[A-Za-z0-9_.-]{1,200}$/;

const headers = (apiKey: string, json: boolean): Record<string, string> => ({
  "x-goog-api-key": apiKey,
  "Api-Revision": GEMINI_API_REVISION,
  ...(json ? { "Content-Type": "application/json" } : {}),
});

const interactionUrl = (id: string): string => {
  if (!ID_PATTERN.test(id)) throw new GeminiReadError("Not a Gemini interaction id.", null);
  return `${GEMINI_INTERACTIONS_URL}/${encodeURIComponent(id)}`;
};

type Raw = { kind: "answer"; status: number; text: string } | { kind: "timeout" } | { kind: "network"; name: string };

/** One request with a hard budget. The race makes the timeout hold even for a fetch that ignores its signal. */
async function call(conn: GeminiConnection, url: string, init: RequestInit, timeoutMs: number): Promise<Raw> {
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
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    return { kind: "answer", status: res.status, text: await res.text() };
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

/** Google's `error.status` (e.g. `RESOURCE_EXHAUSTED`) when it is plain upper-case words; nothing else is kept. */
function googleStatus(text: string): string | null {
  const status = (parseJson(text) as { error?: { status?: unknown } } | undefined)?.error?.status;
  return typeof status === "string" && /^[A-Z_]{1,40}$/.test(status) ? status : null;
}

function toInteraction(body: unknown): GeminiInteraction | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const rec = body as { id?: unknown; status?: unknown };
  return { id: typeof rec.id === "string" && rec.id ? rec.id : null, status: typeof rec.status === "string" ? rec.status : null, body };
}

export async function create(conn: GeminiConnection, body: GeminiCreateBody, options: { expect?: GeminiOutputType; timeoutMs?: number } = {}): Promise<GeminiOutcome> {
  const started = Date.now();
  const ms = () => Date.now() - started;
  const fail = (charged: "no" | "maybe", httpStatus: number | null, code: GeminiErrorCode, message: string, google: string | null = null): GeminiFailure => {
    conn.log?.("studio.gemini.create_failed", { model: body.model, httpStatus, code, charged, google, ms: ms() });
    return { ok: false, charged, httpStatus, code, message, ms: ms() };
  };
  const raw = await call(conn, GEMINI_INTERACTIONS_URL, { method: "POST", headers: headers(conn.apiKey, true), body: JSON.stringify(body) }, options.timeoutMs ?? conn.timeoutMs ?? GEMINI_DEFAULT_TIMEOUT_MS);
  if (raw.kind === "timeout") return fail("maybe", null, "provider_timeout", "Gemini did not answer in time; it may still have been charged.");
  if (raw.kind === "network") return fail("maybe", null, "provider_unknown", `Gemini could not be reached (${raw.name}); it may still have been charged.`);
  if (raw.status < 200 || raw.status >= 300) {
    const refused = NOT_CHARGED[raw.status];
    if (refused) return fail("no", raw.status, refused.code, refused.message, googleStatus(raw.text));
    return fail("maybe", raw.status, "provider_error", `Gemini failed (HTTP ${raw.status}); it may still have been charged.`, googleStatus(raw.text));
  }
  const interaction = toInteraction(parseJson(raw.text));
  if (!interaction) return fail("maybe", raw.status, "bad_body", "Gemini sent back something Studio can't read; it may still have been charged.");
  if (interaction.status === "failed" || interaction.status === "cancelled") return fail("maybe", raw.status, "job_failed", `Gemini stopped this job (${interaction.status}); it may still have been charged.`);
  if (body.background === true) {
    if (!interaction.id) return fail("maybe", raw.status, "bad_body", "Gemini did not return a job id; it may still have been charged.");
    return { ok: true, httpStatus: raw.status, interaction, ms: ms() };
  }
  if (interaction.status === "incomplete") return fail("maybe", raw.status, "incomplete", "Gemini cut the answer short; it was still charged. Shorten the request.");
  const expect = options.expect ?? ((body.response_format?.type as GeminiOutputType | undefined) ?? "text");
  if (!geminiOutput(interaction.body, expect)) return fail("maybe", raw.status, "no_output", "Gemini answered without a result; it may still have been charged.");
  return { ok: true, httpStatus: raw.status, interaction, ms: ms() };
}

export async function get(conn: GeminiConnection, id: string): Promise<GeminiInteraction> {
  const raw = await call(conn, interactionUrl(id), { method: "GET", headers: headers(conn.apiKey, false) }, conn.timeoutMs ?? GEMINI_DEFAULT_TIMEOUT_MS);
  if (raw.kind === "timeout") throw new GeminiReadError("Gemini status read timed out.", null);
  if (raw.kind === "network") throw new GeminiReadError(`Gemini status read failed (${raw.name}).`, null);
  if (raw.status < 200 || raw.status >= 300) throw new GeminiReadError(`Gemini status read failed (HTTP ${raw.status}).`, raw.status);
  const interaction = toInteraction(parseJson(raw.text));
  if (!interaction) throw new GeminiReadError("Gemini status read returned something Studio can't read.", raw.status);
  return interaction;
}

export async function remove(conn: GeminiConnection, id: string): Promise<{ ok: boolean; httpStatus: number | null }> {
  let raw: Raw;
  try {
    raw = await call(conn, interactionUrl(id), { method: "DELETE", headers: headers(conn.apiKey, false) }, conn.timeoutMs ?? GEMINI_DEFAULT_TIMEOUT_MS);
  } catch {
    raw = { kind: "network", name: "Error" };
  }
  const httpStatus = raw.kind === "answer" ? raw.status : null;
  const ok = httpStatus !== null && httpStatus >= 200 && httpStatus < 300;
  if (!ok) conn.log?.("studio.gemini.delete_failed", { httpStatus, reason: raw.kind });
  return { ok, httpStatus };
}

export function geminiClient(conn: GeminiConnection): GeminiClient {
  return {
    fake: false,
    create: (body, options) => create(conn, body, options),
    get: (id) => get(conn, id),
    remove: (id) => remove(conn, id),
  };
}

/** The real client with the company's key, or the fake under PIB_STUDIO_FAKE_PROVIDER=1 (no key read, no network). */
export async function geminiClientFor(config: Pick<StudioConfig, "geminiKey">, extra: Omit<GeminiConnection, "apiKey"> = {}): Promise<GeminiClient> {
  if (fakeProviderOn()) return fakeGeminiClient();
  return geminiClient({ ...extra, apiKey: await config.geminiKey() });
}

export interface GeminiOutput {
  type: GeminiOutputType;
  mimeType: string | null;
  /** Base64 media (image, video, audio). Untrusted: the caller sniffs the decoded bytes (rule PAR-9909). */
  data: string | null;
  /** Text output: every text block of that step, joined. */
  text: string | null;
}

/**
 * All results of `type` from the last `model_output` step that holds any block of `type`. Used for multi-output
 * Nano Banana 3 calls (`svg_layering` returns SVG + PNG preview; `decompose` returns 3–6 PNG layers).
 */
export function geminiOutputs(body: unknown, type: GeminiOutputType): GeminiOutput[] {
  const steps = (body as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  let found: GeminiOutput[] = [];
  for (const step of steps) {
    const rec = step as { type?: unknown; content?: unknown } | null;
    if (rec?.type !== "model_output" || !Array.isArray(rec.content)) continue;
    const blocks = rec.content.filter((b): b is Record<string, unknown> => !!b && typeof b === "object" && (b as { type?: unknown }).type === type);
    if (type === "text") {
      const text = blocks.map((b) => (typeof b.text === "string" ? b.text : "")).join("");
      if (text) found = [{ type, mimeType: null, data: null, text }];
      continue;
    }
    const items: GeminiOutput[] = [];
    for (const b of blocks) {
      if (typeof b.data === "string" && b.data) items.push({ type, mimeType: typeof b.mime_type === "string" ? b.mime_type : null, data: b.data, text: null });
    }
    if (items.length > 0) found = items;
  }
  return found;
}

/**
 * The result: from the last `model_output` step that holds a block of `type`, the last such block (media) or its text
 * blocks joined (text). `thought` and other steps are skipped. Null when there is none.
 */
export function geminiOutput(body: unknown, type: GeminiOutputType): GeminiOutput | null {
  const all = geminiOutputs(body, type);
  return all.length > 0 ? all[all.length - 1]! : null;
}

export type BackgroundState = { state: "pending" } | { state: "done"; output: GeminiOutput; outputs: GeminiOutput[] } | { state: "failed"; charged: "maybe"; code: GeminiErrorCode; message: string };

/** What a background interaction read by `get` means for the job (plan T3 queue mapping). Every failure is "maybe". */
export function backgroundState(interaction: GeminiInteraction, expect: GeminiOutputType): BackgroundState {
  if (interaction.status === "in_progress") return { state: "pending" };
  if (interaction.status === "completed") {
    const outputs = geminiOutputs(interaction.body, expect);
    if (outputs.length > 0) return { state: "done", output: outputs[outputs.length - 1]!, outputs };
    return { state: "failed", charged: "maybe", code: "no_output", message: "Gemini finished without a result; it may still have been charged." };
  }
  if (interaction.status === "incomplete") return { state: "failed", charged: "maybe", code: "incomplete", message: "Gemini cut the job short; it was still charged." };
  const status = interaction.status && /^[a-z_]{1,20}$/.test(interaction.status) ? interaction.status : "unknown status";
  return { state: "failed", charged: "maybe", code: "job_failed", message: `Gemini stopped this job (${status}); it may still have been charged.` };
}
