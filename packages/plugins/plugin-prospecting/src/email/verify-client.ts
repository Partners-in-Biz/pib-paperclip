/**
 * The email verify client (W2-13, PAR-21567; plan PAR-21470 17.12 and the amendment of 22 Dec 2026, decision PAR-21574
 * Option 2): MillionVerifier's single-email REST API, not a self-hosted probe.
 *
 * `openVerifier` decides once per batch, and nothing is called when it refuses (`VerifyRefusedError`):
 * - G5: `nativeDiscovery` `off` refuses. `fixtures` answers per fixture domain with no network and no spend
 *   (`verified.test` ok, `catchall.test` catch_all, `unknown.test` unknown, anything else invalid). `live` calls the API.
 *   A gate that cannot be read refuses.
 * - G4 (replaces the HELO and health check): live needs the API key (a secret ref at `millionVerifier.apiKey`), the
 *   day's rate (`millionVerifier.zarPerUsd` and `millionVerifier.fxDate`), and a credits read that answers above 0. A
 *   missing key, a failed config or secret read, a failed credits read, or 0 credits refuses.
 *
 * Every live `verify` reserves one credit through `spend.ts` first (a refused reserve calls nothing), then settles it
 * when the API answered a result, and releases it when the call was not charged (an `error` answer or a non-200). A
 * transport that throws may have reached the API, so it settles (errs towards over-counting).
 *
 * The key travels in the query string, so the request URL is never logged and never put in an error.
 *
 * Price: USD 37 for 10,000 credits is 0.37 US cents a credit. `Price` holds whole cents only, so the credit is priced in
 * gross ZAR cents: 0.37 x the day's rate x (1 + `USD_UPLIFT_PCT`), rounded up.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { isSecretRef, readConfig, valueAtPath } from "@partnersinbiz/pib-plugin-kit";
import { serviceGet, type ServiceResponse } from "../fetcher.js";
import { readNativeDiscovery } from "../native-discovery.js";
import { releaseSpend, reserveSpend, settleSpend, SpendError, USD_UPLIFT_PCT, type Price } from "../spend.js";

export const MV_SOURCE_KEY = "service:millionverifier";
export const MV_API = "https://api.millionverifier.com/api/v3/";
export const MV_CREDITS = "https://api.millionverifier.com/api/v3/credits";
export const MV_KEY_PATH = "millionVerifier.apiKey";
export const MV_RATE_PATH = "millionVerifier.zarPerUsd";
export const MV_FX_DATE_PATH = "millionVerifier.fxDate";
/** Seconds MillionVerifier waits for the mail server (2 to 60). */
export const MV_TIMEOUT_S = 20;
/** USD 37 / 10,000 credits, in US cents per credit. */
export const MV_CREDIT_US_CENTS = 0.37;

export const FIXTURE_ANSWERS: Readonly<Record<string, VerifyStatus>> = Object.freeze({ "verified.test": "verified", "catchall.test": "catch_all", "unknown.test": "unknown" });

export type VerifyStatus = "verified" | "catch_all" | "unknown" | "invalid" | "error";

export interface VerifyAnswer {
  status: VerifyStatus;
  verifier: "millionverifier" | "fixtures";
  probedAt: string;
  /** MillionVerifier's own fields, kept for provenance. */
  result?: string;
  subresult?: string;
  quality?: string;
  role?: boolean;
  free?: boolean;
}

/** Nothing was called: the gate, the key, the credits or the spend cap refused. */
export class VerifyRefusedError extends Error {}

export type VerifyTransport = (url: string) => Promise<ServiceResponse>;

export interface VerifierDeps {
  /** Tests pass a fake; the default is the allow-listed `serviceGet` (the only door to the network). */
  transport?: VerifyTransport;
  now?: () => Date;
}

export interface Verifier {
  mode: "fixtures" | "live";
  verify(email: string): Promise<VerifyAnswer>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
const str = (v: unknown, max = 60): string | undefined => (typeof v === "string" && v ? v.slice(0, max) : undefined);

/** Gross ZAR cents for one credit at the day's rate. Pure. */
export function creditPriceZarCents(zarPerUsd: number): number {
  return Math.max(1, Math.ceil(Number((MV_CREDIT_US_CENTS * zarPerUsd * (100 + USD_UPLIFT_PCT) / 100).toFixed(6))));
}

/** The fixture answer for an address: by its domain. Pure. */
export function fixtureAnswer(email: string): VerifyStatus {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  return FIXTURE_ANSWERS[domain] ?? "invalid";
}

/**
 * One MillionVerifier answer to our status. `charged` is false when the API says it did not charge (an `error` field, a
 * non-200 or a body that is not a result). Pure.
 */
export function mapMillionVerifier(httpStatus: number, body: string): { status: VerifyStatus; charged: boolean; fields: Omit<VerifyAnswer, "status" | "verifier" | "probedAt"> } {
  if (httpStatus !== 200) return { status: "error", charged: false, fields: {} };
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "error", charged: false, fields: {} };
    parsed = value as Record<string, unknown>;
  } catch {
    return { status: "error", charged: false, fields: {} };
  }
  if (typeof parsed.error === "string" && parsed.error.trim()) return { status: "error", charged: false, fields: {} };
  const result = typeof parsed.result === "string" ? parsed.result.toLowerCase() : "";
  const fields = {
    result: str(result),
    subresult: str(parsed.subresult),
    quality: str(parsed.quality),
    ...(typeof parsed.role === "boolean" ? { role: parsed.role } : {}),
    ...(typeof parsed.free === "boolean" ? { free: parsed.free } : {}),
  };
  const status: VerifyStatus | null = result === "ok" ? "verified" : result === "catch_all" ? "catch_all" : result === "unknown" ? "unknown" : result === "invalid" || result === "disposable" ? "invalid" : null;
  return status ? { status, charged: true, fields } : { status: "error", charged: false, fields: {} };
}

async function liveSettings(ctx: PluginContext, companyId: string): Promise<{ apiKey: string; price: Price }> {
  let config: Record<string, unknown>;
  try {
    config = await readConfig(ctx, companyId);
  } catch (error) {
    throw new VerifyRefusedError(`The Prospecting settings could not be read, so no address was verified: ${message(error)}`);
  }
  const raw = valueAtPath(config, MV_KEY_PATH);
  if (raw === undefined || raw === null || raw === "") throw new VerifyRefusedError(`The MillionVerifier API key is not set: pick the Paperclip secret at ${MV_KEY_PATH}. No address was verified.`);
  if (!isSecretRef(raw)) throw new VerifyRefusedError(`The MillionVerifier API key must be a Paperclip secret (a secret ref), not text: pick it at ${MV_KEY_PATH}. No address was verified.`);
  const rate = valueAtPath(config, MV_RATE_PATH);
  const fxDate = valueAtPath(config, MV_FX_DATE_PATH);
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || rate > 1000 || typeof fxDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(fxDate)) {
    throw new VerifyRefusedError(`The day's rate is not set: fill ${MV_RATE_PATH} (ZAR per USD) and ${MV_FX_DATE_PATH} (YYYY-MM-DD). No address was verified.`);
  }
  let apiKey: string | undefined;
  try {
    apiKey = (await ctx.secrets.resolve(raw, { companyId, configPath: MV_KEY_PATH }))?.trim();
  } catch (error) {
    throw new VerifyRefusedError(`The MillionVerifier API key secret could not be read, so no address was verified: ${message(error)}`);
  }
  if (!apiKey) throw new VerifyRefusedError("The MillionVerifier API key secret is empty. No address was verified.");
  return { apiKey, price: { currency: "ZAR", amountMinor: creditPriceZarCents(rate) } };
}

/** G4: the credits read must answer, and above 0. Free: MillionVerifier charges no credit for it. */
async function checkCredits(transport: VerifyTransport, apiKey: string): Promise<number> {
  let credits: unknown;
  try {
    const res = await transport(`${MV_CREDITS}?api=${encodeURIComponent(apiKey)}`);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const body = JSON.parse(await res.text()) as Record<string, unknown>;
    if (typeof body.error === "string" && body.error.trim()) throw new Error(body.error.slice(0, 80));
    credits = body.credits;
  } catch (error) {
    throw new VerifyRefusedError(`The MillionVerifier credits read failed, so no address was verified: ${error instanceof Error && !error.message.includes(apiKey) ? message(error) : "the request failed"}.`);
  }
  if (typeof credits !== "number" || !Number.isFinite(credits)) throw new VerifyRefusedError("The MillionVerifier credits read gave no number, so no address was verified.");
  if (credits <= 0) throw new VerifyRefusedError("MillionVerifier has 0 credits left: a person buys a pack first. No address was verified.");
  return credits;
}

/** Opens the verifier for one batch of one company, or throws `VerifyRefusedError` (nothing called). See the file header. */
export async function openVerifier(ctx: PluginContext, companyId: string, actor: string, deps: VerifierDeps = {}): Promise<Verifier> {
  const now = deps.now ?? (() => new Date());
  let mode;
  try {
    mode = await readNativeDiscovery(ctx, companyId);
  } catch (error) {
    throw new VerifyRefusedError(`${message(error)} No address was verified.`);
  }
  if (mode === "off") throw new VerifyRefusedError("Native discovery is off for this company: no address was verified.");
  if (mode === "fixtures") {
    return { mode, verify: async (email) => ({ status: fixtureAnswer(email), verifier: "fixtures", probedAt: now().toISOString() }) };
  }
  const transport = deps.transport ?? ((url: string) => serviceGet(ctx, url));
  const { apiKey, price } = await liveSettings(ctx, companyId);
  await checkCredits(transport, apiKey);
  return {
    mode,
    async verify(email) {
      let reservation;
      try {
        reservation = await reserveSpend(ctx, companyId, { sourceKey: MV_SOURCE_KEY, price, actor });
      } catch (error) {
        throw new VerifyRefusedError(`${error instanceof SpendError ? error.message : message(error)} No address was verified.`);
      }
      if (!reservation.ok) throw new VerifyRefusedError(`The pilot spend cap would be passed (${reservation.reservedCents} cents for one credit): no address was verified.`);
      let mapped;
      try {
        const res = await transport(`${MV_API}?api=${encodeURIComponent(apiKey)}&email=${encodeURIComponent(email)}&timeout=${MV_TIMEOUT_S}`);
        mapped = mapMillionVerifier(res.status, await res.text());
      } catch {
        // It may have reached the API: count it (over-count, never under-count). Not an attempt.
        await settleSpend(ctx, companyId, reservation.ledgerId, reservation.reservedCents);
        return { status: "error", verifier: "millionverifier", probedAt: now().toISOString() };
      }
      if (mapped.charged) await settleSpend(ctx, companyId, reservation.ledgerId, reservation.reservedCents);
      else await releaseSpend(ctx, companyId, reservation.ledgerId);
      return { status: mapped.status, verifier: "millionverifier", probedAt: now().toISOString(), ...mapped.fields };
    },
  };
}
