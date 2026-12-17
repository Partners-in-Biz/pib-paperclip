/**
 * Books & KDP native plugin settings (`Settings -> Plugins -> Books & KDP`).
 * Declares `instanceConfigSchema` using Paperclip secret pickers (`secretField`) so API keys
 * and OAuth tokens are never stored in plaintext, and merges saved plugin settings cleanly
 * with the company's `kdp_connector_config` record.
 */
import type { JsonSchema, PluginContext } from "@paperclipai/plugin-sdk";
import { secretField } from "@partnersinbiz/pib-plugin-kit";
import { KDP_MARKETPLACES, type KdpConnectorConfig, type KdpMarketplace } from "./domain.js";

export interface BooksPluginSettings {
  saved: boolean;
  /** Kill switch for paid Studio generation from the Books page (PAR-20679). Off until the dogfood passes. */
  studioGenerateFromBooks: boolean;
  kdp: {
    accountLabel: string;
    defaultMarketplace: KdpMarketplace;
    browserAssistEnabled: boolean;
    dailyPublishCap: number;
  };
  research: {
    provider: "manual" | "keepa" | "rainforest" | "dataforseo";
    apiKeyRef: string;
    autoRankSync: boolean;
  };
  amazonAds: {
    region: "NA" | "EU" | "FE";
    profileId: string;
    clientId: string;
    clientSecretRef: string;
    refreshTokenRef: string;
  };
}

export function instanceConfigSchema(): JsonSchema {
  return {
    type: "object",
    title: "Books & KDP",
    description:
      "Configure Amazon KDP connector preferences, optional Keepa/Rainforest BSR tracking keys, and optional Amazon Ads LWA credentials for this company. All API keys and OAuth tokens use Paperclip Secrets.",
    properties: {
      studioGenerateFromBooks: {
        type: "boolean",
        title: "Generate in Studio from Books",
        description: "Lets people start a paid Studio generation (cover, headshot, logo) from a book or pen name. It uses Studio's monthly credit cap and ledger. Off until it has been tested.",
        default: false,
      },
      kdp: {
        type: "object",
        title: "Amazon KDP Publishing",
        description: "Account label, default marketplace, and pib-browser Draft Assist safety guardrails.",
        properties: {
          accountLabel: {
            type: "string",
            title: "KDP account label",
            description: "Friendly label for this company's KDP Bookshelf account (e.g. PiB Publishing KDP).",
            default: "",
          },
          defaultMarketplace: {
            type: "string",
            title: "Default Amazon marketplace",
            enum: [...KDP_MARKETPLACES],
            default: "US",
          },
          browserAssistEnabled: {
            type: "boolean",
            title: "Enable pib-browser KDP Draft Assist",
            description: "Allows agents to stage KDP titles as Drafts via pib-browser. Never clicks final Publish automatically.",
            default: true,
          },
          dailyPublishCap: {
            type: "integer",
            title: "Daily KDP draft safety cap (1–3)",
            description: "Maximum titles staged per 24h to protect your Amazon KDP account (Amazon's limit is 3/day).",
            minimum: 1,
            maximum: 3,
            default: 3,
          },
        },
      },
      research: {
        type: "object",
        title: "Live BSR & Market Research",
        description: "Amazon buyer autocomplete works free with no key. Add Keepa or Rainforest below for automated daily ASIN BSR & review tracking.",
        properties: {
          provider: {
            type: "string",
            title: "Research API provider",
            enum: ["manual", "keepa", "rainforest"],
            default: "manual",
          },
          apiKey: secretField(
            "Research API key",
            "Optional Keepa API or Rainforest API key stored as a Paperclip Secret.",
          ) as JsonSchema,
          autoRankSync: {
            type: "boolean",
            title: "Daily automated BSR rank sync",
            description: "When enabled, checks live catalog ASINs daily at 06:15 UTC via the configured research provider.",
            default: false,
          },
        },
      },
      amazonAds: {
        type: "object",
        title: "Amazon Advertising API (LWA OAuth2)",
        description: "Optional live Amazon Ads sync for Sponsored Products & Real ACoS proposals. You can also import Amazon Ads CSVs with no API keys.",
        properties: {
          region: {
            type: "string",
            title: "Amazon Ads region",
            enum: ["NA", "EU", "FE"],
            default: "NA",
          },
          profileId: {
            type: "string",
            title: "Amazon Ads Profile ID",
            description: "Numeric profileId for your KDP advertising account.",
            default: "",
          },
          clientId: {
            type: "string",
            title: "Amazon LWA Client ID",
            description: "Login with Amazon client ID (amzn1.application-oa2-client...).",
            default: "",
          },
          clientSecret: secretField(
            "Amazon LWA Client Secret",
            "Paperclip Secret holding your Login with Amazon client secret.",
          ) as JsonSchema,
          refreshToken: secretField(
            "Amazon LWA Refresh Token",
            "Paperclip Secret holding your LWA refresh token (or JSON {\"clientSecret\",\"refreshToken\"}).",
          ) as JsonSchema,
        },
      },
    },
  };
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v.trim() : fallback);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
const clampCap = (v: unknown, fallback = 3): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(1, Math.min(3, Math.round(v))) : fallback;

function asMarketplace(v: unknown, fallback: KdpMarketplace = "US"): KdpMarketplace {
  return typeof v === "string" && (KDP_MARKETPLACES as readonly string[]).includes(v) ? (v as KdpMarketplace) : fallback;
}

function asProvider(v: unknown, fallback: BooksPluginSettings["research"]["provider"] = "manual"): BooksPluginSettings["research"]["provider"] {
  return v === "keepa" || v === "rainforest" || v === "dataforseo" || v === "manual" ? v : fallback;
}

function asRegion(v: unknown, fallback: "NA" | "EU" | "FE" = "NA"): "NA" | "EU" | "FE" {
  return v === "NA" || v === "EU" || v === "FE" ? v : fallback;
}

/** Loads native Paperclip plugin settings (`Settings -> Plugins -> Books & KDP`) for a company. */
export async function loadBooksSettings(ctx: PluginContext, companyId?: string): Promise<BooksPluginSettings> {
  let raw: Record<string, unknown> | null = null;
  try {
    const got = await (ctx.config.get as (c?: string) => Promise<unknown>)(companyId);
    if (got && typeof got === "object" && !Array.isArray(got)) raw = got as Record<string, unknown>;
  } catch {
    raw = null;
  }
  const kdp = rec(raw?.kdp);
  const research = rec(raw?.research);
  const ads = rec(raw?.amazonAds);
  return {
    saved: raw !== null,
    studioGenerateFromBooks: raw?.studioGenerateFromBooks === true,
    kdp: {
      accountLabel: str(kdp.accountLabel),
      defaultMarketplace: asMarketplace(kdp.defaultMarketplace, "US"),
      browserAssistEnabled: bool(kdp.browserAssistEnabled, true),
      dailyPublishCap: clampCap(kdp.dailyPublishCap, 3),
    },
    research: {
      provider: asProvider(research.provider, "manual"),
      apiKeyRef: str(research.apiKey),
      autoRankSync: bool(research.autoRankSync, false),
    },
    amazonAds: {
      region: asRegion(ads.region, "NA"),
      profileId: str(ads.profileId),
      clientId: str(ads.clientId),
      clientSecretRef: str(ads.clientSecret),
      refreshTokenRef: str(ads.refreshToken),
    },
  };
}

/**
 * Merges DB-stored `kdp_connector_config` with native Plugin Settings so credentials and switches
 * configured in `Settings -> Plugins -> Books & KDP` take effect immediately alongside `/books`.
 */
export function mergeConnectorWithSettings(
  dbConn: KdpConnectorConfig,
  settings: BooksPluginSettings,
): KdpConnectorConfig & { amazonAdsClientSecretRef: string } {
  return {
    ...dbConn,
    kdpAccountLabel: dbConn.kdpAccountLabel || settings.kdp.accountLabel,
    defaultMarketplace: dbConn.kdpAccountLabel ? dbConn.defaultMarketplace : settings.kdp.defaultMarketplace,
    researchProvider: dbConn.researchProvider !== "manual" ? dbConn.researchProvider : settings.research.provider,
    researchApiKeyRef: dbConn.researchApiKeyRef || settings.research.apiKeyRef,
    amazonAdsRegion: dbConn.amazonAdsProfileId ? dbConn.amazonAdsRegion : settings.amazonAds.region,
    amazonAdsProfileId: dbConn.amazonAdsProfileId || settings.amazonAds.profileId,
    amazonAdsClientId: dbConn.amazonAdsClientId || settings.amazonAds.clientId,
    amazonAdsRefreshTokenRef: dbConn.amazonAdsRefreshTokenRef || settings.amazonAds.refreshTokenRef,
    amazonAdsClientSecretRef: settings.amazonAds.clientSecretRef,
    browserAssistEnabled: dbConn.browserAssistEnabled && settings.kdp.browserAssistEnabled,
    autoRankSync: dbConn.autoRankSync || settings.research.autoRankSync,
    dailyPublishCap: Math.min(dbConn.dailyPublishCap || 3, settings.kdp.dailyPublishCap || 3),
  };
}

/** Resolves a Paperclip secret reference safely via `ctx.secrets.resolve`. */
export async function resolveBooksSecret(ctx: PluginContext, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (!trimmed) return "";
  try {
    return (await ctx.secrets.resolve(trimmed)) ?? "";
  } catch {
    return "";
  }
}
