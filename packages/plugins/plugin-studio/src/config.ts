/**
 * Studio settings. The bucket is the company's private one (shared with Mailbox and Billing, each in its own folder),
 * and the Higgsfield key is a secret reference. Monthly caps are not settings here: they live in `credit_limits`, are
 * set on the Studio page by a company owner and apply to the next generation.
 */
import type { JsonSchema, PluginContext } from "@paperclipai/plugin-sdk";
import { decisionsRollupSettingSchema, SecretResolver, secretField } from "@partnersinbiz/pib-plugin-kit";
import { StudioError } from "./errors.js";
import type { PrivateBucket } from "./storage.js";

/** Board generations per person per UTC day when the setting is absent (Ada's number, plan PAR-14257 3c). */
export const DEFAULT_BOARD_DAILY_LIMIT = 20;

/** Keys under `providers` in the plugin settings: one default per capability, two for lip-sync (audio, typed line). */
export type ProviderSetting = "stt" | "tts" | "lipsync" | "lipsyncLine" | "looks" | "reframe" | "matting";

export function instanceConfigSchema(): JsonSchema {
  return {
    type: "object",
    properties: {
      r2: {
        type: "object",
        title: "Private storage (Cloudflare R2)",
        properties: {
          accountId: { type: "string", title: "Account ID" },
          bucket: { type: "string", title: "Private bucket", description: "Not a public one: drafts and client work live here." },
          accessKeyId: { type: "string", title: "Access key ID" },
          secretAccessKey: secretField("Secret access key"),
        },
      },
      higgsfield: {
        type: "object",
        title: "Higgsfield",
        properties: { apiKey: secretField("API key", "platform.higgsfield.ai key, as <key-id>:<key-secret>.") },
      },
      xai: {
        type: "object",
        title: "xAI voice",
        properties: { apiKey: secretField("API key", "console.x.ai key for voice: auto-captions (grok-voice-transcribe) and voiceover. The Voice plugin's key works here too.") },
      },
      stability: {
        type: "object",
        title: "Stability AI",
        properties: { apiKey: secretField("Stability AI key", "platform.stability.ai key for Stable Audio music.") },
      },
      elevenlabs: {
        type: "object",
        title: "ElevenLabs voice",
        properties: { apiKey: secretField("API key", "elevenlabs.io API key (optional: pick ElevenLabs for voiceover or auto-captions).") },
      },
      gemini: {
        type: "object",
        title: "Google Gemini",
        properties: {
          apiKey: secretField(
            "API key",
            "Gemini API key (Paperclip Secret GEMINI_API_KEY) for Lyria music, Nano Banana images, Gemini voice, Omni video and Gemini 4 writing. Studio stops all Gemini use at USD 8 a month, across every company.",
          ),
        },
      },
      stock: {
        type: "object",
        title: "Stock media (Pexels / Pixabay)",
        properties: {
          pexelsApiKey: secretField("Pexels API key", "Optional free Pexels API key (pexels.com/api) for commercial-safe B-roll video & photo search."),
          pixabayApiKey: secretField("Pixabay API key", "Optional free Pixabay API key (pixabay.com/api/docs) for commercial-safe B-roll video & photo search."),
        },
      },
      decisionsRollupEnabled: decisionsRollupSettingSchema(),
      financeEmit: {
        type: "boolean",
        title: "Report spend to Finance",
        description: "On: each credit ledger row is sent once to the company's finance ledger, so spend shows per member. Off: nothing is sent.",
        default: true,
      },
      boards: {
        type: "object",
        title: "Planning Canvas boards",
        properties: {
          cards: { type: "boolean", title: "Studio media on boards", description: "Off: every Studio card on a board shows a placeholder and the board's Studio panel is empty.", default: true },
          generate: { type: "boolean", title: "Generate on boards", description: "On: people (and agents working from a board's chat) can generate images and videos from a board. Off by default.", default: false },
          boardGenerationDailyLimit: {
            type: "integer",
            title: "Board generations per person per day",
            description: "Abuse guard, counted per person per UTC day (failed generations don't count). The monthly credit cap is the spend control.",
            minimum: 0,
            default: DEFAULT_BOARD_DAILY_LIMIT,
          },
        },
      },
      providers: {
        type: "object",
        title: "Voice providers",
        description: "Which provider each voice job uses unless the job names one.",
        properties: {
          stt: { type: "string", title: "Speech to text", enum: ["xai", "elevenlabs"], default: "xai" },
          tts: { type: "string", title: "Text to speech", enum: ["xai", "elevenlabs", "gemini"], default: "xai" },
          // Lip-sync keys: src/providers/registry.ts LIPSYNC (kept as literals so this file loads no registry code).
          lipsync: { type: "string", title: "Lip-sync to your audio", enum: ["wan-3.0-prime", "wan-2.7", "seedance-2.5-reference", "grok-video-1.5"], default: "wan-3.0-prime" },
          lipsyncLine: { type: "string", title: "Lip-sync a typed line", enum: ["seedance-2.5-dialogue"], default: "seedance-2.5-dialogue" },
          // Look pack keys: src/providers/registry.ts LOOK_PACKS (literal, same reason).
          looks: { type: "string", title: "Look pack for video clips", enum: ["pib-basic"], default: "pib-basic" },
          // Reframe keys: src/providers/registry.ts PROVIDERS.reframe (literal, same reason).
          reframe: { type: "string", title: "Reframe for other shapes", enum: ["local-face", "centre"], default: "local-face" },
          // Matting keys: src/providers/registry.ts PROVIDERS.matting (literal, same reason).
          matting: { type: "string", title: "Background removal", enum: ["local-fast", "local-fine"], default: "local-fast" },
        },
      },
    },
  };
}

async function read(ctx: PluginContext, companyId: string): Promise<Record<string, unknown>> {
  return ((await ctx.config.get(companyId)) ?? {}) as Record<string, unknown>;
}

/** One handle per job run or request: the host limits secret resolves per minute, and this remembers them. */
export class StudioConfig {
  private raw: Promise<Record<string, unknown>>;
  private secrets: Promise<SecretResolver>;

  constructor(ctx: PluginContext, companyId: string) {
    this.raw = read(ctx, companyId);
    this.secrets = this.raw.then((raw) => new SecretResolver(ctx, companyId, raw));
    // A failed settings read rejects both; a caller that reads only `raw` (boardCardsOn) must not leave `secrets` as
    // an unhandled rejection. Callers that await `secrets` still get the error.
    this.secrets.catch(() => undefined);
  }

  async bucket(): Promise<PrivateBucket> {
    const r2 = ((await this.raw).r2 ?? {}) as Record<string, unknown>;
    const field = (name: string) => (typeof r2[name] === "string" ? (r2[name] as string).trim() : "");
    const secretAccessKey = await (await this.secrets).get("r2.secretAccessKey");
    if (!field("accountId") || !field("bucket") || !field("accessKeyId") || !secretAccessKey) {
      throw new StudioError("Studio's private storage is not set up in this company's plugin settings.", "not_configured");
    }
    return { accountId: field("accountId"), bucket: field("bucket"), accessKeyId: field("accessKeyId"), secretAccessKey };
  }

  async higgsfieldKey(): Promise<string> {
    const key = await (await this.secrets).get("higgsfield.apiKey");
    if (!key) throw new StudioError("Studio's Higgsfield key is not set up in this company's plugin settings.", "not_configured");
    return key;
  }

  async xaiKey(): Promise<string> {
    const key = await (await this.secrets).get("xai.apiKey");
    if (!key) throw new StudioError("Voice needs an xAI key: set it under \"xAI voice\" in Studio's plugin settings.", "not_configured");
    return key;
  }

  async stabilityKey(): Promise<string> {
    const key = await (await this.secrets).get("stability.apiKey");
    if (!key) throw new StudioError("Music needs a Stability AI key: set it under \"Stability AI\" in Studio's plugin settings.", "not_configured");
    return key;
  }

  /** Read per call and never kept in a module variable (plan PAR-16114, Risks: the key). */
  async geminiKey(): Promise<string> {
    const key = await (await this.secrets).get("gemini.apiKey");
    if (!key) throw new StudioError("Gemini needs a key: set it under \"Google Gemini\" in Studio's plugin settings.", "not_configured");
    return key;
  }

  async elevenLabsKey(): Promise<string> {
    const key = await (await this.secrets).get("elevenlabs.apiKey");
    if (!key) throw new StudioError("Voiceover with ElevenLabs needs a key: set it under \"ElevenLabs voice\" in Studio's plugin settings.", "not_configured");
    return key;
  }

  /** Optional free stock-media API key (`pexels` or `pixabay`); returns null when not configured. */
  async stockKey(provider: "pexels" | "pixabay"): Promise<string | null> {
    const path = provider === "pexels" ? "stock.pexelsApiKey" : "stock.pixabayApiKey";
    const key = await (await this.secrets).get(path).catch(() => null);
    return key && key.trim() ? key.trim() : null;
  }

  /** The company default provider key for a capability, as set in the plugin settings (undefined when unset). */
  async providerDefault(cap: ProviderSetting): Promise<string | undefined> {
    const providers = ((await this.raw).providers ?? {}) as Record<string, unknown>;
    const v = providers[cap];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  }

  /** Studio media cards on Planning Canvas boards (PAR-14280): on unless set to false; off when the settings read fails. */
  async boardCardsOn(): Promise<boolean> {
    try {
      const boards = ((await this.raw).boards ?? {}) as Record<string, unknown>;
      return boards.cards !== false;
    } catch {
      return false;
    }
  }

  /** Report Studio spend to the finance ledger (PAR-16292): on unless set to false; off when the settings read fails. */
  async financeEmitOn(): Promise<boolean> {
    try {
      return (await this.raw).financeEmit !== false;
    } catch {
      return false;
    }
  }

  /** Generation from a board (PAR-14281): off unless set to true; off when the settings read fails. */
  async boardGenerationOn(): Promise<boolean> {
    try {
      const boards = ((await this.raw).boards ?? {}) as Record<string, unknown>;
      return boards.generate === true;
    } catch {
      return false;
    }
  }

  /** Board generations one person may start per UTC day. A missing or malformed value is the default. */
  async boardGenerationDailyLimit(): Promise<number> {
    try {
      const value = (((await this.raw).boards ?? {}) as Record<string, unknown>).boardGenerationDailyLimit;
      return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : DEFAULT_BOARD_DAILY_LIMIT;
    } catch {
      return DEFAULT_BOARD_DAILY_LIMIT;
    }
  }

  /** Whether a secret reference resolves to a value. */
  async hasSecret(path: string): Promise<boolean> {
    return Boolean(await (await this.secrets).get(path).catch(() => null));
  }
}
