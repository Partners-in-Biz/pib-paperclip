/**
 * Company config for the SEO plugin. Saving it once for the PiB company is
 * what authorises the scheduled jobs to act on that company (jobs have no
 * invocation scope; the host allows a job's call only for a company with a
 * saved config row). Secrets are secret-refs resolved at call time.
 */
import type { JsonSchema, PluginContext } from "@paperclipai/plugin-sdk";
import { decisionsRollupSettingSchema, jevConfigSchema, oauthCallbackUrl, readConfig, secretField, SecretResolver } from "@partnersinbiz/pib-plugin-kit";
import { DEFAULT_LAUNCH_GATE, LAUNCH_GATES, type LaunchGate } from "./engine/launch.js";
import { AUTOPILOT_MODES, type AutopilotMode } from "./engine/sprint.js";
import { DEFAULT_TIMEZONE, validTimezone } from "./engine/time.js";
import { PLUGIN_ID } from "./namespace.js";
import { DEFAULT_DAILY_HOUR, readSeoPreferences } from "./preferences.js";

export { DEFAULT_DAILY_HOUR };

export const instanceConfigSchema: JsonSchema = {
  type: "object",
  title: "SEO settings",
  description:
    "Save these settings once for the Partners in Biz company. Saving is what lets the hourly and weekly SEO jobs work for the company. Google OAuth redirect URI to register: shown on the SEO page (<Public base URL>/_plugins/<plugin installation id>/ui/oauth-callback.html).",
  properties: {
    publicBaseUrl: {
      type: "string",
      title: "Public base URL",
      description: "The URL people use to open Paperclip, e.g. https://paperclip.partnersinbiz.online. Required to connect Google Search Console.",
    },
    encryptionKey: secretField(
      "Token encryption key",
      "A secret (16+ characters) used to encrypt stored Google tokens. Changing it means reconnecting Search Console.",
    ),
    timezone: {
      type: "string",
      title: "Timezone",
      description: "Sprint days, the daily run and audit days use this timezone. Moved to the Preferences section on the SEO page: once set there, this field is ignored.",
      default: DEFAULT_TIMEZONE,
    },
    dailyHourLocal: {
      type: "integer",
      title: "Daily run hour",
      description: "Local hour (0–23) after which the daily SEO run materialises tasks and pulls data. Moved to the Preferences section on the SEO page: once set there, this field is ignored.",
      default: DEFAULT_DAILY_HOUR,
      minimum: 0,
      maximum: 23,
    },
    defaultAutopilotMode: {
      type: "string",
      title: "Default autopilot mode for new sprints",
      description: "off: every task goes to the sprint owner. safe: the SEO agent works its tasks; anything that publishes, sends or changes the live site needs sign-off. full: the agent finishes its tasks without sign-off. Moved to the Preferences section on the SEO page: once set there, this field is ignored.",
      enum: [...AUTOPILOT_MODES],
      default: "safe",
    },
    google: {
      type: "object",
      title: "Google (Search Console)",
      description:
        "Preferred: one service account for every sprint (Site Verification API + Search Console API enabled). The agent verifies our own sites with it and clients add its email as a Search Console user. The OAuth client is the fallback for a property only a person's account can reach.",
      properties: {
        serviceAccountJson: secretField(
          "Google service account key",
          "A Paperclip secret holding the whole JSON key file (Google Cloud → IAM → Service accounts → Keys → Add key → JSON).",
        ),
        clientId: { type: "string", title: "OAuth client ID (fallback)" },
        clientSecret: secretField("OAuth client secret (fallback)"),
      },
    },
    pagespeedApiKey: secretField("PageSpeed Insights API key (optional)", "Raises the PageSpeed quota. Without it Google may rate-limit the daily checks."),
    bingApiKey: secretField("Bing Webmaster API key (optional)", "From Bing Webmaster Tools → Settings → API access. Enables inbound link counts and Bing organic query/page stats."),
    aiProbes: {
      type: "object",
      title: "AI visibility probes (optional)",
      description: "Optional API keys for deterministic search-grounded AI visibility checks (probe-ai-visibility). Unconfigured providers are skipped honestly and never faked.",
      properties: {
        geminiApiKey: secretField("Gemini API key (optional)", "Enables live Google Search-grounded Gemini visibility probes."),
        openaiApiKey: secretField("OpenAI API key (optional)", "Enables live ChatGPT web-search visibility probes."),
        perplexityApiKey: secretField("Perplexity API key (optional)", "Enables live Perplexity Sonar citation probes."),
      },
    },
    launchGate: {
      type: "string",
      title: "Site-live gate",
      description:
        "Whether SEO work waits for a sprint's site to be live. off: no check. observe: the site is checked and the verdict recorded, nothing is held. enforce: a sprint whose site is not live is paused as Waiting for launch, checked daily, and starts the day the site is live. Switching to off or observe releases every held sprint at the next daily run.",
      enum: [...LAUNCH_GATES],
      default: DEFAULT_LAUNCH_GATE,
    },
    signoffDelegateAgentIds: {
      type: "array",
      title: "Sign-off delegate agents",
      description: "Agents allowed to approve applying a Reviewer-passed page change on a pr_only site (standing approval). Only an instance admin saves this.",
      items: { type: "string", format: "uuid" },
      default: [],
    },
    jev: jevConfigSchema() as unknown as JsonSchema,
    decisionsRollupEnabled: decisionsRollupSettingSchema(),
  },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The saved delegate list: uuids only, lower case, deduplicated. Anything else (or no list) is the empty list (off). */
export function parseDelegateAgentIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((v): v is string => typeof v === "string" && UUID.test(v.trim())).map((v) => v.trim().toLowerCase()))];
}

export interface SeoConfig {
  saved: boolean;
  publicBaseUrl: string | null;
  timezone: string;
  dailyHourLocal: number;
  defaultAutopilotMode: AutopilotMode;
  googleClientId: string | null;
  /** Host settings form only (an instance admin saves it); never a preference. Empty = no agent may grant. */
  signoffDelegateAgentIds: string[];
  /** Host settings form only: the site-live gate (engine/launch.ts). Default observe. */
  launchGate: LaunchGate;
}

export function parseSeoConfig(raw: Record<string, unknown>): SeoConfig {
  const google = (raw.google && typeof raw.google === "object" ? raw.google : {}) as Record<string, unknown>;
  const hour = Number(raw.dailyHourLocal);
  const mode = raw.defaultAutopilotMode;
  const base = typeof raw.publicBaseUrl === "string" && raw.publicBaseUrl.trim() ? raw.publicBaseUrl.trim() : null;
  return {
    saved: Object.keys(raw).length > 0,
    publicBaseUrl: base,
    timezone: validTimezone(raw.timezone) ? String(raw.timezone) : DEFAULT_TIMEZONE,
    dailyHourLocal: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_DAILY_HOUR,
    defaultAutopilotMode: AUTOPILOT_MODES.includes(mode as AutopilotMode) ? (mode as AutopilotMode) : "safe",
    googleClientId: typeof google.clientId === "string" && google.clientId.trim() ? google.clientId.trim() : null,
    signoffDelegateAgentIds: parseDelegateAgentIds(raw.signoffDelegateAgentIds),
    launchGate: LAUNCH_GATES.includes(raw.launchGate as LaunchGate) ? (raw.launchGate as LaunchGate) : DEFAULT_LAUNCH_GATE,
  };
}

export interface LoadedConfig {
  config: SeoConfig;
  secrets: SecretResolver;
  /** The saved settings as stored (the Jev block is read from here). */
  raw: Record<string, unknown>;
}

/**
 * Read config for one company. Always pass the company explicitly (jobs have no scope).
 * Timezone, daily hour and default autopilot come from the company's preferences (row, else the
 * saved host-form value, else the default); a failed preferences read keeps the host-form values.
 */
export async function loadSeoConfig(ctx: PluginContext, companyId: string): Promise<LoadedConfig> {
  const raw = await readConfig(ctx, companyId);
  const parsed = parseSeoConfig(raw);
  const prefs = await readSeoPreferences(ctx, companyId, parsed).catch((error: unknown) => {
    ctx.logger.info("SEO preferences read failed; using the saved settings", { companyId, error: error instanceof Error ? error.message : String(error) });
    return parsed;
  });
  return { config: { ...parsed, ...prefs }, secrets: new SecretResolver(ctx, companyId, raw), raw };
}

/**
 * `<publicBaseUrl>/_plugins/<installation uuid>/ui/oauth-callback.html`. The host
 * serves static plugin files only by installation uuid, which the SEO page
 * reports on load (kit `rememberPluginUiBase`).
 */
export function gscRedirectUri(publicBaseUrl: string, uiBase: string | null): string {
  if (!uiBase) throw new Error("The SEO callback address is not known yet. Open the SEO page once, then try again.");
  return oauthCallbackUrl(publicBaseUrl, uiBase);
}

export function validateSeoConfig(raw: Record<string, unknown>): { ok: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (raw.timezone != null && raw.timezone !== "" && !validTimezone(raw.timezone)) errors.push(`Unknown timezone: ${String(raw.timezone)}`);
  if (raw.dailyHourLocal != null && raw.dailyHourLocal !== "") {
    const hour = Number(raw.dailyHourLocal);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) errors.push("Daily run hour must be a whole number from 0 to 23");
  }
  if (typeof raw.publicBaseUrl === "string" && raw.publicBaseUrl.trim()) {
    try {
      const parsed = new URL(raw.publicBaseUrl.trim());
      if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(parsed.hostname)) {
        errors.push("Public base URL must use https (http only for localhost)");
      }
    } catch {
      errors.push("Public base URL is not a valid URL");
    }
  } else {
    warnings.push("Public base URL is empty: Paperclip links in issues are relative and the OAuth fallback cannot be used.");
  }
  if (typeof raw.encryptionKey === "string" && raw.encryptionKey.trim()) {
    warnings.push("Token encryption key is stored as plain text; pick a Paperclip secret instead.");
  }
  if (raw.signoffDelegateAgentIds != null) {
    const list = raw.signoffDelegateAgentIds;
    if (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !UUID.test(v.trim()))) errors.push("Sign-off delegate agents must be a list of agent ids (uuids)");
  }
  if (raw.launchGate != null && raw.launchGate !== "" && !LAUNCH_GATES.includes(raw.launchGate as LaunchGate)) errors.push("Site-live gate must be off, observe or enforce");
  const google = (raw.google && typeof raw.google === "object" ? raw.google : {}) as Record<string, unknown>;
  if (google.clientId && !google.clientSecret) warnings.push("Google client secret is missing.");
  if (typeof google.serviceAccountJson === "string" && google.serviceAccountJson.trim()) {
    warnings.push("The Google service account key is stored as plain text; pick a Paperclip secret instead.");
  }
  const jev = (raw.jev && typeof raw.jev === "object" ? raw.jev : {}) as Record<string, unknown>;
  if (typeof jev.apiKey === "string" && jev.apiKey.trim()) {
    warnings.push("Gemini API key is stored as plain text; pick a Paperclip secret instead.");
  }
  return { ok: errors.length === 0, errors, warnings };
}
