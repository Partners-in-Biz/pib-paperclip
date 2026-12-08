import { presignUrl } from "@partnersinbiz/pib-plugin-kit";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { PipelineStepCtx } from "./pipeline.js";
import type { R2Config } from "./r2-store.js";
import { readR2Config } from "./settings.js";

/** Presigned GET lifetime: the provider fetches the audio at once (same as playback.ts). */
export const AUDIO_URL_TTL_SEC = 300;

export interface AudioSourceDeps {
  r2Config?: (ctx: PluginContext, companyId: string) => Promise<R2Config | null>;
  now?: () => Date;
}

/**
 * Audio for a recording in state `twilio_deleted` and later: a presigned R2 GET for the copy the
 * `received` step stored (the Twilio copy is gone by then). Uses the same R2 config that stored it.
 */
export function makeR2AudioSource(deps?: AudioSourceDeps): (sc: PipelineStepCtx) => Promise<string> {
  const readConfig = deps?.r2Config ?? readR2Config;
  return async (sc) => {
    const { row } = sc;
    if (!row.r2_key) throw new Error("recording has no R2 copy (r2_key missing)");
    if (!row.company_id) throw new Error("recording has no company_id");

    const cfg = await readConfig(sc.ctx, row.company_id);
    if (!cfg) throw new Error("R2 not configured for company");

    return presignUrl({
      method: "GET",
      host: `${cfg.accountId}.r2.cloudflarestorage.com`,
      path: `/${cfg.bucket}/${row.r2_key}`,
      region: "auto",
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      expiresSec: AUDIO_URL_TTL_SEC,
      now: deps?.now?.() ?? new Date(),
    });
  };
}
