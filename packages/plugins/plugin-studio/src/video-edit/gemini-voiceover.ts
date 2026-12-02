/**
 * Voiceover on Gemini TTS (PAR-16132, plan PAR-16114 T4). Called from `voiceoverAction` when the provider is `gemini`;
 * the xAI and ElevenLabs path in voiceover.ts is untouched.
 *
 * Money rules (plan "Existing refund, retry and catch-all paths", AC4b), the same as Gemini music (music.ts):
 * - the USD 30 Gemini cap is checked and the reserve written under `provider:gemini`, a lock shared by every company,
 *   nested inside the company lock (the music lock order); the row's provider is `gemini`;
 * - only a typed `charged: "no"` failure (400, 401, 403, 404, 429 on create) is refunded, and only by the call that
 *   moves the row out of `synthesizing`, so a race with the stale-row sweeper refunds at most once;
 * - `charged: "maybe"` (timeout, 5xx, network, a 200 without WAV) keeps the reserve: "It may have been charged.";
 * - a store failure after a good synth keeps the reserve: "charged, not saved";
 * - on success the row settles at max(estimate, Google's usage) (gemini/price.ts `settleCredits`), never down.
 * RPC budget (AC5): the host kills a tool RPC at 30 s. The action waits `GEMINI_WAIT_MS` (12 s) for the voice; past that
 * it answers `synthesizing` and the voice lands in the Library without being placed. Probe and placement run against
 * a `t0 + 27 s` deadline; past it the answer is `voiceover_not_placed` (asset and charge kept).
 * Logs carry the outcome code and `ms`, never the script or the key.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { storeAsset, type StoreInput } from "../assets.js";
import type { StudioConfig } from "../config.js";
import { credits, table } from "../db.js";
import { StudioError } from "../errors.js";
import { checkGeminiCap, settleCredits } from "../gemini/price.js";
import { adjust, assertFits, assertRunFits, capCheck, currentPeriod, refund, reserve, withCompanyLock, type LedgerTarget } from "../ledger.js";
import { ttsFor } from "../providers/registry.js";
import { objectUrl } from "../storage.js";
import { applyOpsAction } from "./actions.js";
import { addAudioOps } from "./audio-ops.js";
import { GEMINI_WAIT_MS, MUSIC_RPC_DEADLINE_MS } from "./music.js";
import { probeMedia } from "./probe.js";
import type { getVideoEdit } from "./store.js";
import { TtsChargedError } from "./tts.js";
import { ttsEstimate } from "./tts-price.js";
import type { VoiceoverActor, VoiceoverDeps } from "./voiceover.js";

export { GEMINI_WAIT_MS };
/** Probe and placement must end by `t0 + this`, leaving 3 s of the 30 s RPC for the answer. */
export const VOICEOVER_RPC_DEADLINE_MS = MUSIC_RPC_DEADLINE_MS;

export interface GeminiVoiceoverInput {
  script: string;
  base: number;
  voice: string;
  language: string;
  at: number;
  /** When the action started (the RPC clock). */
  t0: number;
}

type Edit = Awaited<ReturnType<typeof getVideoEdit>>;

/** The client's message with its own hedge removed, then the definitive charge note (never said twice). */
export function withChargeNote(message: string, refunded: boolean): string {
  const base = message.replace(/[;,]?\s*(it may still have been charged|nothing was charged)\.?\s*$/i, "").replace(/[.\s]*$/, "");
  return `${base}. ${refunded ? "Nothing was charged." : "It may have been charged."}`;
}
type JobResult = { ok: true; credits: number } | { ok: false; error: StudioError };

export async function geminiVoiceover(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: VoiceoverActor, deps: VoiceoverDeps, v: GeminiVoiceoverInput, edit: Edit, config: StudioConfig) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms).unref?.()));
  const requestDate = new Date(v.t0);
  const estimate = ttsEstimate(v.script.length, deps.ceiling, "gemini", requestDate); // over the ceiling: refused here, nothing reserved or sent
  const tts = deps.tts ?? (await ttsFor("gemini", config)); // no key: not_configured here, nothing reserved
  const wanted = v.voice;
  const voice = wanted ? tts.voices.find((x) => x.toLowerCase() === wanted.toLowerCase()) : (tts.defaultVoice ?? tts.voices[0]);
  if (!voice) throw new StudioError(`voice must be one of: ${tts.voices.join(", ")}.`, "bad_request");
  const scope: ClientScope = edit.client ? ({ kind: edit.client.kind, id: edit.client.id } as ClientScope) : null;
  const id = randomUUID();
  const period = currentPeriod();
  const ledger: LedgerTarget = { generationId: id, companyId, clientKind: edit.client?.kind ?? null, clientRef: edit.client?.id ?? null, period };
  const name = typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 200) : `Voiceover: ${edit.title}`.slice(0, 200);

  // The provider lock is shared by every company: one Gemini account, one cap. Same order as music.
  await withCompanyLock(companyId, () =>
    withCompanyLock("provider:gemini", async () => {
      await checkGeminiCap(ctx, period, estimate); // a throwing read fails closed
      assertFits(await capCheck(ctx, companyId, scope, period), estimate);
      if (actor.runId) await assertRunFits(ctx, companyId, actor.runId, estimate, actor.agentId);
      // `synthesizing`, never queued/submitting/submitted/storing: the generation queue would pick those up.
      await ctx.db.execute(
        `INSERT INTO ${table(ctx, "generations")} (id, group_id, company_id, client_kind, client_ref, client_name, project_id, issue_id, agent_id, run_id, user_id, provider, model, prompt, params, name, status, period, estimated_credits)
         VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'gemini', $11, $12, $13::jsonb, $14, 'synthesizing', $15, $16)`,
        [id, companyId, ledger.clientKind, ledger.clientRef, edit.client?.name ?? null, edit.projectId, actor.issueId ?? null, actor.agentId ?? null, actor.runId ?? null, actor.userId ?? null, tts.model, `Voiceover, ${v.script.length} characters`, JSON.stringify({ editId: edit.id, voice, language: v.language, chars: v.script.length, licence: "gemini-api-terms", synthid: true }), name, period, estimate],
      );
      await reserve(ctx, ledger, estimate);
    }),
  );

  const settle = (status: "succeeded" | "failed", fields: string, values: unknown[]) =>
    ctx.db.execute(`UPDATE ${table(ctx, "generations")} SET status = '${status}', ${fields}, finished_at = now(), updated_at = now() WHERE id = $1 AND status = 'synthesizing'`, [id, ...values]);
  const log = (outcome: string, ms: number | null) => ctx.logger.info("studio.voiceover", { generationId: id, provider: "gemini", outcome, ms });

  // Never rejects: a late failure must not become an unhandled rejection.
  const job: Promise<JobResult> = (async (): Promise<JobResult> => {
    const started = now();
    try {
      let made: Awaited<ReturnType<typeof tts.synthesize>>;
      try {
        made = await tts.synthesize({ text: v.script, voice: voice!, language: v.language });
      } catch (error) {
        // Only a typed "no" is refunded; anything else (or an untyped error) may have been billed.
        const charged = error instanceof TtsChargedError ? error.charged : "maybe";
        const e = error instanceof StudioError ? error : new StudioError("Gemini text to speech failed.", "provider_unknown");
        const moved = await settle("failed", "error_code = $2, error_message = $3", [e.code, e.message.slice(0, 500)]);
        const refunded = charged === "no" && Boolean(moved.rowCount);
        if (refunded) await refund(ctx, ledger, estimate);
        log(e.code, now() - started);
        return { ok: false, error: new StudioError(withChargeNote(e.message, refunded), e.code) };
      }
      const settled = settleCredits(estimate, made.usageCredits ?? null);
      const extra = credits(settled - estimate); // usage above the estimate: up, never down
      const adjustUp = () => (extra > 0 ? adjust(ctx, ledger, extra) : Promise.resolve());
      try {
        const store = deps.store ?? ((input: StoreInput) => storeAsset(ctx, config, input));
        await store({ id, companyId, scope, clientName: edit.client?.name ?? null, projectId: edit.projectId, issueId: actor.issueId ?? null, name, source: "generated", sourceRef: `generation:${id}`, generationId: id, agentId: actor.agentId ?? null, userId: actor.userId ?? null, bytes: made.audio, mime: made.mime });
      } catch {
        const message = `The voiceover was made (${settled} credits charged) but could not be saved: charged, not saved. Try again later.`;
        await settle("failed", "error_code = $2, error_message = $3", ["store_failed", message]); // no refund: Google billed
        await adjustUp();
        log("store_failed", now() - started);
        return { ok: false, error: new StudioError(message, "store_failed") };
      }
      const done = await settle("succeeded", "asset_id = $1, actual_credits = $2", [settled]);
      await adjustUp();
      // The sweeper failed the row first: the asset is stored and the charge kept, but the row says "failed".
      if (!done.rowCount) ctx.logger.warn("studio.voiceover.orphan_asset", { generationId: id });
      log("succeeded", now() - started);
      return { ok: true, credits: settled };
    } catch (error) {
      // The ledger or the database failed: the row stays `synthesizing` and the sweeper fails it without a refund.
      log("job_error", null);
      return { ok: false, error: new StudioError(`The voiceover failed unexpectedly. It may have been charged. ${error instanceof StudioError ? error.message : ""}`.trim(), "voiceover_failed") };
    }
  })();

  const first = await Promise.race([job, sleep(Math.max(0, v.t0 + GEMINI_WAIT_MS - now())).then(() => null)]);
  if (first === null) {
    return { status: "synthesizing" as const, generationId: id, message: "Still making the voiceover. It will be in the Library in a minute or two; add it with Add audio. Don't start it again." };
  }
  if (!first.ok) throw first.error;

  try {
    const deadline = v.t0 + VOICEOVER_RPC_DEADLINE_MS;
    const left = () => deadline - now();
    const probe = deps.probe ?? (async (key: string, timeoutSec?: number) => probeMedia(objectUrl(await config.bucket(), companyId, "GET", key, 600), timeoutSec ? { timeoutSec } : {}));
    const late = () => new StudioError("the 30 second limit for this request ran out.", "voiceover_not_placed");
    // A step still running at the deadline loses the race; its late result is dropped.
    const within = async <T,>(work: Promise<T>): Promise<T> => {
      if (left() <= 0) throw late();
      const done = await Promise.race([work.then((value) => ({ value })), sleep(left()).then(() => null)]);
      if (done === null) throw late();
      return done.value;
    };
    const rows = await within(ctx.db.query<{ r2_key: string }>(`SELECT r2_key FROM ${table(ctx, "asset_versions")} WHERE asset_id = $1 AND version = 1`, [id]));
    const length = (await within(probe(rows[0]?.r2_key ?? "", Math.max(1, Math.floor(left() / 1000))))).durationSec;
    const made = addAudioOps(edit.doc, { id, version: 1, seconds: length }, v.at);
    if ("error" in made) throw new StudioError(made.error, "no_room");
    // At the deadline the answer is voiceover_not_placed, but this apply keeps running and may still place the clip.
    const saved = await within(applyOpsAction(ctx, companyId, { editId: edit.id, baseRevision: v.base, ops: made.ops }, { userId: actor.userId, agentId: actor.agentId }));
    return { ...saved, status: "succeeded" as const, assetId: id, clipId: made.clipId, start: made.start, creditsCharged: first.credits };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new StudioError(`The voiceover was made and saved as asset ${id} (${first.credits} credits charged), but it was not added to the edit: ${why} Add asset ${id} from the Library.`, "voiceover_not_placed");
  }
}
