/**
 * Shared monthly focus contract across Social, Ads, Campaigns and SEO (PAR-15466).
 *
 * One theme, one audience, one offer/ask, real proof items, and one target metric
 * per company scope (own work or one CRM client) per calendar month (`YYYY-MM`).
 *
 * Social owns the canonical Growth program storage (`constraints.focus` and
 * `constraints.focusLog`). Ads, Campaigns, and SEO read the same monthly focus
 * over the plugin event bus (`requestMonthlyFocus` / `readMonthlyFocus`), with
 * strict company and client-scope verification so a reply for another company or
 * client is never accepted.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { parseClientParam, type ClientScope } from "./client-ref.js";
import { GrowthError } from "./growth/engine.js";

export const MONTHLY_FOCUS_PRODUCER_PLUGIN = "partnersinbiz.social" as const;

/** Plugins that read the canonical monthly focus from Social over the event bus. */
export const MONTHLY_FOCUS_CONSUMER_PLUGINS = [
  "partnersinbiz.ads",
  "partnersinbiz.campaigns",
  "partnersinbiz.seo",
] as const;

export const MONTHLY_FOCUS_EVENTS = {
  requested: "monthly-focus.requested",
  read: "monthly-focus.read",
  failed: "monthly-focus.failed",
} as const;

export interface MonthlyFocus {
  /** `YYYY-MM`, in the company's time zone. */
  month: string;
  /** What the month is about, in one line. */
  theme: string;
  /** Who it is for: one kind of person, and the moment they are in. */
  audience: string;
  /** The one thing we want them to do. */
  offer: string;
  /** Real material to build from: results with their source, client stories, screens, numbers. Never invented. */
  proof: string[];
  /** The one number that says the month worked (legacy key kept for compatibility). */
  metric: string;
  /** Canonical alias for `metric` across Social, Ads, Campaigns and SEO. */
  targetMetric: string;
  setBy: string;
  setAt: string;
}

export interface ClosedFocus extends MonthlyFocus {
  /** What the month taught: the hooks, creatives and angles to keep or drop. */
  learned: string | null;
  closedAt: string;
}

export type MonthlyFocusState = "none" | "current" | "next" | "expired";

export interface MonthlyFocusView {
  focus: MonthlyFocus | null;
  state: MonthlyFocusState;
  thisMonth: string;
  note?: string;
  past: ClosedFocus[];
}

export type MonthlyFocusClientRef = { kind: string; ref: string } | null;

export type MonthlyFocusResult =
  | { status: "read"; requestId: string; client: MonthlyFocusClientRef; view: MonthlyFocusView }
  | { status: "failed"; requestId: string; reason: string }
  | { status: "no_ack"; requestId: string };

export interface MonthlyFocusTarget {
  companyId: string;
  client: MonthlyFocusClientRef;
  timezone?: string | null;
  requestId?: string;
  timeoutMs?: number;
}

export const MONTHLY_FOCUS_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MONTHLY_FOCUS_LOG_MAX = 12;
const DEFAULT_TIMEOUT_MS = 1_000;
/** After a no_ack, skip the bus for this long so a missing Social plugin costs one wait, not one per read. */
export const MONTHLY_FOCUS_NO_ACK_BACKOFF_MS = 30_000;
const noAckUntil = new WeakMap<object, number>();
const REF_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The month of `now` in a time zone, as `YYYY-MM`. */
export function monthIn(timezone: string, now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(now);
    return `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}`;
  } catch {
    return now.toISOString().slice(0, 7);
  }
}

const isFocusShape = (v: unknown): v is Partial<MonthlyFocus> & { month: string; theme: string } =>
  Boolean(v) &&
  typeof v === "object" &&
  typeof (v as MonthlyFocus).month === "string" &&
  typeof (v as MonthlyFocus).theme === "string";

const str = (v: unknown, max = 500): string => (typeof v === "string" ? v.slice(0, max) : "");

/** Normalizes any stored or event-transferred focus object with both `metric` and `targetMetric` populated. */
export function normalizeMonthlyFocus(raw: unknown): MonthlyFocus | null {
  if (!isFocusShape(raw)) return null;
  const r = raw as Record<string, unknown>;
  const metric = str(r.targetMetric ?? r.metric, 160) || str(r.metric, 160);
  const proof = Array.isArray(r.proof)
    ? r.proof.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim().slice(0, 300)).slice(0, 10)
    : [];
  return {
    month: str(r.month, 7),
    theme: str(r.theme, 200),
    audience: str(r.audience, 300),
    offer: str(r.offer, 300),
    proof,
    metric,
    targetMetric: metric,
    setBy: str(r.setBy, 120),
    setAt: str(r.setAt, 64),
  };
}

export function normalizeClosedFocus(raw: unknown): ClosedFocus | null {
  const base = normalizeMonthlyFocus(raw);
  if (!base) return null;
  const r = raw as Record<string, unknown>;
  return {
    ...base,
    learned: typeof r.learned === "string" ? r.learned.slice(0, 800) : null,
    closedAt: str(r.closedAt, 64),
  };
}

export function focusOf(program: { constraints: unknown }): MonthlyFocus | null {
  const constraints = program.constraints && typeof program.constraints === "object" ? (program.constraints as Record<string, unknown>) : {};
  return normalizeMonthlyFocus(constraints.focus);
}

export function focusLogOf(program: { constraints: unknown }): ClosedFocus[] {
  const constraints = program.constraints && typeof program.constraints === "object" ? (program.constraints as Record<string, unknown>) : {};
  const log = constraints.focusLog;
  if (!Array.isArray(log)) return [];
  return log.map(normalizeClosedFocus).filter((f): f is ClosedFocus => f !== null);
}

/** What agents and UIs see: the focus, whether it is this month's, and guidance when missing or expired. */
export function focusOut(program: { constraints: unknown }, thisMonth: string): MonthlyFocusView {
  const focus = focusOf(program);
  const state: MonthlyFocusState = !focus
    ? "none"
    : focus.month === thisMonth
      ? "current"
      : focus.month > thisMonth
        ? "next"
        : "expired";
  const note =
    state === "none"
      ? `No focus is set. Before you plan or draft, set this month's (${thisMonth}) with set-focus: one theme, one audience, one ask, one number, and the real material to build from.`
      : state === "expired"
        ? `The focus is from ${focus!.month}. Close it and set ${thisMonth}'s with set-focus: say what last month taught (learned), from hook-board.`
        : undefined;
  return { focus, state, thisMonth, ...(note ? { note } : {}), past: focusLogOf(program).slice(0, 3) };
}

function parseLine(params: Record<string, unknown>, key: string, max: number, required = true): string | null {
  const value = params[key];
  if (value == null || value === "") {
    if (required) throw new GrowthError(`${key} is required`);
    return null;
  }
  if (typeof value !== "string") throw new GrowthError(`${key} must be text`);
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) {
    if (required) throw new GrowthError(`${key} is required`);
    return null;
  }
  if (text.length > max) throw new GrowthError(`${key} is ${text.length} characters; at most ${max}`);
  return text;
}

function parseProofList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\n+/) : [];
  const out = Array.from(
    new Set(
      raw
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.replace(/\s+/g, " ").trim())
        .filter(Boolean),
    ),
  );
  if (out.length === 0) {
    throw new GrowthError(
      "proof is required: list the real material this month's posts are built from (a result with its source, a client story, a real screen, a number). Ask for it if you have none; never invent it.",
    );
  }
  if (out.length > 10 || out.some((p) => p.length > 300)) {
    throw new GrowthError("proof: up to 10 items, 300 characters each");
  }
  return out;
}

/** Validates input parameters for setting a monthly focus; accepts either `targetMetric` or `metric`. */
export function parseMonthlyFocusParams(
  params: Record<string, unknown>,
  thisMonth: string,
  setBy: string,
  now: Date = new Date(),
): { focus: MonthlyFocus; learned: string | null } {
  const month = parseLine(params, "month", 7, false) ?? thisMonth;
  if (!MONTHLY_FOCUS_MONTH_RE.test(month)) throw new GrowthError("month must look like 2026-11");
  if (month !== thisMonth) {
    throw new GrowthError(`A focus is set for the current month (${thisMonth}). Set the next month's when it starts.`);
  }
  const metricRaw = params.targetMetric != null && params.targetMetric !== "" ? "targetMetric" : "metric";
  const metric = parseLine(params, metricRaw, 160)!;
  const focus: MonthlyFocus = {
    month,
    theme: parseLine(params, "theme", 200)!,
    audience: parseLine(params, "audience", 300)!,
    offer: parseLine(params, "offer", 300)!,
    proof: parseProofList(params.proof),
    metric,
    targetMetric: metric,
    setBy,
    setAt: now.toISOString(),
  };
  const learned = parseLine(params, "learned", 800, false);
  return { focus, learned };
}

/** Concise plain-text summary of a scope's monthly focus for weekly planning prompts. */
export function formatMonthlyFocusPrompt(view: MonthlyFocusView | null | undefined): string {
  if (!view) return "";
  if (!view.focus) {
    return `No monthly focus is set for this scope (${view.state}). Ask the owner or flag it in your plan; do not invent one.`;
  }
  const f = view.focus;
  const lines = [
    `Monthly focus (${f.month}, ${view.state}): ${f.theme}`,
    view.state === "expired" && `This focus is for a past month (now ${view.thisMonth}). Ask the owner or flag it in your plan; do not treat it as current.`,
    f.audience && `Audience: ${f.audience}`,
    f.offer && `Offer/CTA: ${f.offer}`,
    (f.targetMetric || f.metric) && `Target metric: ${f.targetMetric || f.metric}`,
    f.proof.length > 0 && `Proof: ${f.proof.join(" | ")}`,
  ].filter(Boolean);
  return lines.join("\n");
}

/** Response fields for a plugin's planning read: the view and its ready-to-use prompt. Empty when Social did not answer. */
export function monthlyFocusFields(view: MonthlyFocusView | null | undefined): { monthlyFocus?: MonthlyFocusView; monthlyFocusPrompt?: string } {
  if (!view) return {};
  return { monthlyFocus: view, monthlyFocusPrompt: formatMonthlyFocusPrompt(view) };
}

/** Tool-description and skill text naming the field, so agents know to read it. */
export const MONTHLY_FOCUS_AGENT_NOTE =
  "When present, read `monthlyFocus` (and `monthlyFocusPrompt`) and plan the week around it. If its state is `none` or `expired`, ask the owner or flag it; do not invent a focus.";

// ---------------------------------------------------------------------------
// Cross-plugin event-bus client (Ads, Campaigns, SEO -> Social)
// ---------------------------------------------------------------------------

function normalizeClientRef(raw: unknown): MonthlyFocusClientRef {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind = typeof r.kind === "string" ? r.kind.trim() : "";
  const ref = typeof r.ref === "string" ? r.ref.trim() : typeof r.id === "string" ? r.id.trim() : "";
  if (!kind || !ref || !REF_RE.test(ref)) return null;
  return { kind, ref };
}

function sameClientRef(a: MonthlyFocusClientRef, b: MonthlyFocusClientRef): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.ref === b.ref;
}

export function clientScopeToFocusRef(scope: ClientScope | string | null | undefined): MonthlyFocusClientRef {
  if (!scope || scope === "own") return null;
  if (typeof scope === "string") {
    const parsed = parseClientParam(scope);
    return parsed ? { kind: parsed.kind, ref: parsed.id } : null;
  }
  return { kind: scope.kind, ref: scope.id };
}

function parseViewFromPayload(payload: Record<string, unknown>): MonthlyFocusView | null {
  const thisMonth = typeof payload.thisMonth === "string" && MONTHLY_FOCUS_MONTH_RE.test(payload.thisMonth)
    ? payload.thisMonth
    : new Date().toISOString().slice(0, 7);
  const focus = normalizeMonthlyFocus(payload.focus);
  const past = Array.isArray(payload.past)
    ? payload.past.map(normalizeClosedFocus).filter((f): f is ClosedFocus => f !== null).slice(0, 3)
    : [];
  const rawState = payload.state;
  const state: MonthlyFocusState =
    rawState === "none" || rawState === "current" || rawState === "next" || rawState === "expired"
      ? rawState
      : !focus
        ? "none"
        : focus.month === thisMonth
          ? "current"
          : focus.month > thisMonth
            ? "next"
            : "expired";
  const note = typeof payload.note === "string" && payload.note.trim() ? payload.note.trim().slice(0, 400) : undefined;
  return { focus, state, thisMonth, ...(note ? { note } : {}), past };
}

type PendingEntry = {
  companyId: string;
  client: MonthlyFocusClientRef;
  resolve: (ok: boolean, payload: Record<string, unknown>) => void;
};
type PendingMap = Map<string, PendingEntry>;
const pendingByCtx = new WeakMap<Pick<PluginContext, "events">, PendingMap>();

function pendingFor(ctx: Pick<PluginContext, "events">): PendingMap {
  const known = pendingByCtx.get(ctx);
  if (known) return known;
  const pending: PendingMap = new Map();
  pendingByCtx.set(ctx, pending);
  const on = (event: string, ok: boolean) =>
    ctx.events.on(`plugin.${MONTHLY_FOCUS_PRODUCER_PLUGIN}.${event}` as never, async (e: PluginEvent) => {
      const payload = (e.payload ?? {}) as Record<string, unknown>;
      if (typeof payload.requestId !== "string") return;
      const entry = pending.get(payload.requestId);
      // Never accept a reply from another company or another client scope.
      if (!entry || entry.companyId !== e.companyId) return;
      if (ok && !sameClientRef(entry.client, normalizeClientRef(payload.client))) return;
      pending.delete(payload.requestId);
      entry.resolve(ok, payload);
    });
  on(MONTHLY_FOCUS_EVENTS.read, true);
  on(MONTHLY_FOCUS_EVENTS.failed, false);
  return pending;
}

/** Subscribe a consumer plugin (Ads, Campaigns, SEO) to Social's monthly-focus replies at worker setup. Idempotent. */
export function registerMonthlyFocusReplies(ctx: Pick<PluginContext, "events">): void {
  if (!ctx?.events) return;
  pendingFor(ctx);
}

/** Ask Social for one scope's monthly focus over the plugin event bus. */
export async function requestMonthlyFocus(
  ctx: Pick<PluginContext, "events">,
  target: MonthlyFocusTarget,
): Promise<MonthlyFocusResult> {
  const client = normalizeClientRef(target.client);
  const requestId = target.requestId ?? randomUUID();
  const timeoutMs = target.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pending = pendingFor(ctx);

  const wait = new Promise<MonthlyFocusResult>((resolve) => {
    const timer = setTimeout(() => {
      if (pending.delete(requestId)) resolve({ status: "no_ack", requestId });
    }, timeoutMs);
    timer.unref?.();
    pending.set(requestId, {
      companyId: target.companyId,
      client,
      resolve: (ok, payload) => {
        clearTimeout(timer);
        if (!ok) {
          resolve({
            status: "failed",
            requestId,
            reason: typeof payload.reason === "string" && payload.reason.trim() ? payload.reason.trim().slice(0, 300) : "Monthly focus read failed",
          });
          return;
        }
        const view = parseViewFromPayload(payload);
        if (!view) {
          resolve({ status: "failed", requestId, reason: "Invalid monthly focus reply" });
          return;
        }
        resolve({ status: "read", requestId, client, view });
      },
    });
  });

  try {
    await ctx.events.emit(MONTHLY_FOCUS_EVENTS.requested, target.companyId, {
      requestId,
      client,
      ...(target.timezone ? { timezone: target.timezone } : {}),
    });
  } catch (error) {
    pending.delete(requestId);
    return {
      status: "failed",
      requestId,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return wait;
}

export type MonthlyFocusReader = (
  ctx: Pick<PluginContext, "events">,
  target: MonthlyFocusTarget,
) => Promise<MonthlyFocusResult>;

/**
 * Convenience reader for Ads, Campaigns and SEO playbooks/summaries.
 * Returns `MonthlyFocusView` when Social answers, or `null` when the bus is
 * not registered (e.g. isolated unit tests) or Social is unavailable.
 */
export async function readMonthlyFocus(
  ctx: Pick<PluginContext, "events"> & { logger?: Pick<PluginContext["logger"], "info"> },
  companyId: string,
  scope: ClientScope | string | null | undefined,
  opts: { timezone?: string | null; timeoutMs?: number; reader?: MonthlyFocusReader } = {},
): Promise<MonthlyFocusView | null> {
  if (!opts.reader && (!ctx?.events || !pendingByCtx.has(ctx))) return null;
  if (!opts.reader && (noAckUntil.get(ctx) ?? 0) > Date.now()) return null;
  try {
    const read = opts.reader ?? requestMonthlyFocus;
    const result = await read(ctx, {
      companyId,
      client: clientScopeToFocusRef(scope),
      timezone: opts.timezone ?? null,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (result.status === "no_ack" && !opts.reader) noAckUntil.set(ctx, Date.now() + MONTHLY_FOCUS_NO_ACK_BACKOFF_MS);
    if (result.status !== "read") return null;
    noAckUntil.delete(ctx);
    return result.view;
  } catch (error) {
    ctx?.logger?.info?.("Shared monthly focus read failed", {
      companyId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
