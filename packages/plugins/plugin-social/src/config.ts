/**
 * Social plugin settings: JSON schema for the host settings form and a
 * loader that resolves secrets lazily.
 *
 * Every call passes `companyId` explicitly (jobs have no invocation scope).
 * Secrets are resolved through the kit SecretResolver, which memoises per
 * instance and passes the dot `configPath` the host needs. Create one handle
 * per job run or request; the host allows 30 resolves per minute per company.
 */
import type { JsonSchema, PluginContext } from "@paperclipai/plugin-sdk";
import { pluginUiBase,
  buildKeyring,
  decisionsRollupSettingSchema,
  jevConfigSchema,
  readPreferences,
  requirePublicBaseUrl,
  SecretResolver,
  secretField,
  TokenKeyError,
  type R2Config,
  type TokenKeyring,
} from "@partnersinbiz/pib-plugin-kit";
import {
  ALL_PLATFORMS,
  NEEDS_APP_CREDENTIALS,
  PLATFORM_LABELS,
  bridgeRedirectUri,
  type SocialPlatform,
} from "./platforms.js";
import { DEFAULT_TIMEZONE, SOCIAL_PREFERENCES, validTimezone } from "./preferences.js";

export { DEFAULT_TIMEZONE };
const HAND_EXPIRY_DEFAULT = 72;
const HAND_EXPIRY_MIN = 24;
const HAND_EXPIRY_MAX = 720;
export const DEFAULT_GRAPH_VERSION = "v21.0";
export const DEFAULT_BLUESKY_PDS = "https://bsky.social";
/** Where the client approval page answers unless the settings say otherwise (the service serves under /a/; ops/approval-server). */
export const DEFAULT_APPROVAL_BASE = "https://preview.partnersinbiz.online/a";

const CLIENT_ID_LABEL: Partial<Record<SocialPlatform, string>> = {
  facebook: "Meta app ID",
  instagram: "Instagram app ID (Instagram API with Instagram Login)",
  threads: "Threads app ID",
  linkedin: "Client ID",
  x: "OAuth 2.0 client ID",
  tiktok: "Client key",
  youtube: "Google OAuth client ID",
  pinterest: "App ID",
  reddit: "Client ID (web app)",
  dribbble: "Client ID",
};

// For linkedinPages (not in SocialPlatform union, but we need a label for the UI)
const LINKEDIN_PAGES_LABEL = "LinkedIn Pages app (Community Management API only)";

const PLATFORM_HINT: Partial<Record<SocialPlatform, string>> = {
  facebook: "Facebook Login. Connecting lists every Page you manage plus the Instagram business accounts linked to them.",
  instagram: "Optional. Instagram business accounts linked to a Page can also be connected through Facebook.",
  threads: "Threads API app (use case: Access the Threads API).",
  linkedin: "Products: Sign In with LinkedIn (OpenID Connect) and Share on LinkedIn. Company pages also need the Community Management API.",
  x: "User authentication settings: OAuth 2.0, type Web App (confidential client).",
  tiktok: "Products: Login Kit and Content Posting API. To let TikTok pull videos (PULL_FROM_URL), give the R2 bucket a custom domain, verify it under URL properties in the TikTok app, then add it to Verified media domains.",
  youtube: "Google Cloud OAuth client (Web application) with the YouTube Data API v3 enabled.",
  pinterest: "Pinterest developer app with pins:write, boards:read and boards:write.",
  reddit: "Create a 'web app' at reddit.com/prefs/apps.",
  dribbble: "Dribbble application. Upload scope needs Dribbble approval.",
};

const DEFAULT_API_VERSION: Partial<Record<SocialPlatform, string>> = {
  facebook: DEFAULT_GRAPH_VERSION,
  instagram: DEFAULT_GRAPH_VERSION,
  threads: "v1.0",
};

function platformSchema(platform: SocialPlatform): JsonSchema {
  if (platform === "bluesky") {
    return {
      type: "object",
      title: PLATFORM_LABELS[platform],
      description: "Bluesky connects with a handle and an app password from the Social page. No app is needed.",
      properties: {
        defaultPdsUrl: {
          type: "string",
          title: "Default PDS URL",
          description: `Personal data server used when none is entered on connect. Default ${DEFAULT_BLUESKY_PDS}.`,
        },
      },
    };
  }
  if (platform === "mastodon") {
    return {
      type: "object",
      title: PLATFORM_LABELS[platform],
      description: "Mastodon registers an app on each instance automatically the first time you connect. No app is needed.",
      properties: {
        defaultInstance: {
          type: "string",
          title: "Default instance URL",
          description: "Prefilled on connect, e.g. https://mastodon.social.",
        },
      },
    };
  }
  const properties: Record<string, JsonSchema> = {
    clientId: { type: "string", title: CLIENT_ID_LABEL[platform] ?? "Client ID" },
    clientSecret: secretField("Client secret", "Stored as a Paperclip secret.") as JsonSchema,
    apiVersion: {
      type: "string",
      title: "API version",
      description:
        platform === "linkedin"
          ? "LinkedIn-Version header (YYYYMM). Leave empty to use a recent version automatically."
          : DEFAULT_API_VERSION[platform]
            ? `Default ${DEFAULT_API_VERSION[platform]}.`
            : "Not used by this platform.",
    },
    scopes: {
      type: "string",
      title: "Scopes override",
      description: "Leave empty for the defaults. Space- or comma-separated.",
    },
  };
  if (platform === "tiktok") {
    properties.verifiedMediaHosts = {
      type: "array",
      title: "Verified media domains",
      description: "Domains verified under URL properties in the TikTok app (the sandbox app has its own list), one per entry, e.g. media.partnersinbiz.online. TikTok pulls videos on these itself; all others are uploaded. Exact host match. Empty: always upload.",
      items: { type: "string" },
      default: [],
    };
    properties.useSandbox = {
      type: "boolean",
      title: "Use the TikTok sandbox app",
      description: "Off (default): the production client key and secret above. On: the sandbox pair below, for testing before the app is approved. Never leave on for live posting.",
      default: false,
    };
    properties.sandboxClientId = { type: "string", title: "Sandbox client key" };
    properties.sandboxClientSecret = secretField("Sandbox client secret", "Stored as a Paperclip secret.") as JsonSchema;
  }
  if (platform === "pinterest") {
    properties.useSandbox = {
      type: "boolean",
      title: "Use the Pinterest API sandbox",
      description: "Off (default): production (https://api.pinterest.com/v5). On: API Sandbox (https://api-sandbox.pinterest.com/v5), for testing Trial apps before Standard access is approved. Reconnect after changing this setting. Never leave on for live posting.",
      default: false,
    };
  }
  return {
    type: "object",
    title: PLATFORM_LABELS[platform],
    description: PLATFORM_HINT[platform],
    properties,
  };
}

export function buildInstanceConfigSchema(): JsonSchema {
  const platforms: Record<string, JsonSchema> = {};
  for (const platform of ALL_PLATFORMS) platforms[platform] = platformSchema(platform);

  // LinkedIn Pages app (separate from the personal LinkedIn app)
  platforms.linkedinPages = {
    type: "object",
    title: LINKEDIN_PAGES_LABEL,
    description: "Community Management API app for LinkedIn company pages (separate from the personal LinkedIn app). Products: Community Management API. Required scopes are auto-set.",
    properties: {
      clientId: { type: "string", title: "Client ID" },
      clientSecret: secretField("Client secret", "Stored as a Paperclip secret.") as JsonSchema,
      apiVersion: {
        type: "string",
        title: "API version",
        description: "LinkedIn-Version header (YYYYMM). Leave empty to use a recent version automatically.",
      },
    },
  };

  return {
    type: "object",
    title: "Social",
    description:
      "Save these settings once for the company. The OAuth redirect URI to register with every provider is shown on the Social page: " +
      "<publicBaseUrl>/_plugins/<plugin installation id>/ui/oauth-callback.html (the id changes only if the plugin is reinstalled). " +
      "Client secrets and the encryption key are Paperclip secrets. Account tokens are encrypted at rest.",
    required: ["publicBaseUrl"],
    properties: {
      publicBaseUrl: {
        type: "string",
        title: "Public base URL",
        description: "The address people use to open Paperclip, e.g. https://paperclip.partnersinbiz.online. http is only allowed for localhost.",
      },
      encryptionKey: secretField(
        "Token encryption key",
        "A long random value (at least 16 characters). Changing it without keeping the old one below makes every account reconnect.",
      ) as JsonSchema,
      encryptionKeyVersion: {
        type: "integer",
        title: "Encryption key version",
        description: "Increase when you rotate the key.",
        default: 1,
        minimum: 1,
      },
      previousEncryptionKey: secretField(
        "Previous encryption key",
        "Only while rotating: the old key, so stored tokens still open. They are re-sealed with the new key on refresh.",
      ) as JsonSchema,
      previousEncryptionKeyVersion: {
        type: "integer",
        title: "Previous key version",
        minimum: 1,
      },
      timezone: {
        type: "string",
        title: "Timezone",
        description: `Used for the calendar and the weekly routine. Default ${DEFAULT_TIMEZONE}. Once a company has saved Preferences (Social > Overview > Preferences), those win and this field is ignored for that company.`,
        default: DEFAULT_TIMEZONE,
      },
      linkedinOrgPages: {
        type: "boolean",
        title: "LinkedIn company pages (deprecated)",
        description: "Deprecated: ignored. Configure the LinkedIn Pages app instead.",
        default: false,
      },
      approvalBaseUrl: {
        type: "string",
        title: "Client approval page address",
        description: `Where clients open their post approval links, ending in /a (the approval service answers under /a/). Must start with https://. Default ${DEFAULT_APPROVAL_BASE}. The service is installed once on the server (plugin-social/ops/approval-server).`,
        // Empty is allowed (the default applies); anything else must be https, the one thing a link to a client cannot do without.
        pattern: "^$|^https://",
      },
      ownerCompany: {
        type: "boolean",
        title: "This is the instance's own company",
        description: "On for the one company that runs this instance. It keeps the old \"PiB\" wording for its own work in Growth Lab titles; every other company is named after itself. Company owners edit time zone, agent replies and the name on the Social page.",
        default: false,
      },
      readinessEscalation: {
        type: "boolean",
        title: "Escalate posts that are not scheduled",
        description: "On: every hour, a planned org post that is not scheduled within 72 h of its time gets an issue for its creator, then PiB at 24 h, then a card for the owner at 12 h. Off: nothing is opened; the calendar digest (06:00 and 14:00) lists what it would do, and readiness issues still open are closed.",
        default: false,
      },
      handPostExpiryHours: {
        type: "integer",
        title: "Skip a hand-post after (hours)",
        description: `A copy that waits for a person to post it by hand is skipped this many hours after its slot. Nothing is posted, and it can still be marked as posted. 0 switches it off; otherwise ${HAND_EXPIRY_MIN} to ${HAND_EXPIRY_MAX}. Default ${HAND_EXPIRY_DEFAULT}.`,
        default: HAND_EXPIRY_DEFAULT,
        minimum: 0,
        maximum: HAND_EXPIRY_MAX,
        not: { minimum: 1, maximum: HAND_EXPIRY_MIN - 1 },
      },
      allowAgentReplies: {
        type: "boolean",
        title: "Agents may send inbox replies",
        description: "Off: an agent's reply is saved as a suggestion that a person sends. On: agent replies publish immediately. Once a company has saved Preferences (Social > Overview > Preferences), those win and this field is ignored for that company.",
        default: false,
      },
      // Host settings form only: never a company preference (Noor, PAR-9640 D2), so a company cannot widen it.
      delegatableScopes: {
        type: "array",
        title: "Scopes with a delegated approver",
        description: "Scopes where a person may name a delegated approver. Only an instance admin saves this. Own brands only. One per line: own, or company:<uuid>. Empty: no scope can have one.",
        items: { type: "string" },
        default: [],
      },
      platforms: {
        type: "object",
        title: "Platforms",
        properties: platforms,
      },
      // Inbox triage and Growth Lab post features. Empty: built-in rules (inbox items stay new, no feature tags).
      jev: jevConfigSchema() as unknown as JsonSchema,
      decisionsRollupEnabled: decisionsRollupSettingSchema(),
      r2: {
        type: "object",
        title: "Cloudflare R2 media",
        description: "Uploads go straight to the bucket with a presigned PUT. Platforms read media from the public domain.",
        properties: {
          accountId: { type: "string", title: "Account ID" },
          bucket: { type: "string", title: "Bucket" },
          accessKeyId: { type: "string", title: "Access key ID" },
          secretAccessKey: secretField("Secret access key") as JsonSchema,
          publicMediaBaseUrl: {
            type: "string",
            title: "Public media URL",
            description: "Public domain of the bucket, e.g. https://media.partnersinbiz.online.",
          },
        },
      },
    },
  };
}

export interface PlatformStatus {
  platform: SocialPlatform;
  configured: boolean;
  clientId: string | null;
  hasSecret: boolean;
  apiVersion: string | null;
  scopes: string[] | null;
  missing: string[];
}

export interface ProviderApp {
  platform: SocialPlatform;
  clientId: string;
  clientSecret?: string;
  apiVersion?: string;
  scopes?: string[];
  /** TikTok only: media hosts an admin marked as verified with TikTok (PULL_FROM_URL). */
  verifiedMediaHosts?: string[];
  /** Pinterest only: send API calls to https://api-sandbox.pinterest.com/v5 instead of production. */
  useSandbox?: boolean;
}

export interface SocialConfig {
  companyId: string;
  raw: Record<string, unknown>;
  saved: boolean;
  publicBaseUrl: string | null;
  publicBaseUrlError: string | null;
  timezone: string;
  allowAgentReplies: boolean;
  /** The readiness escalation (72 h creator, 24 h PiB, 12 h owner card). Host settings form only; off unless saved as true. */
  readinessEscalation: boolean;
  /** Hours after its slot a copy that waits for a person is skipped; 0 = never. */
  handPostExpiryHours: number;
  /** Scope keys that may have a delegated approver. Host settings form only (an instance admin saves it); never a preference. Empty = none. */
  delegatableScopes: string[];
  /** The client approval page's base address (settings, else the default), no trailing slash. */
  approvalBaseUrl: string;
  /** True when the settings name an address (the default is in use otherwise). */
  approvalBaseUrlSet: boolean;
  blueskyDefaultPds: string;
  mastodonDefaultInstance: string | null;
  r2Configured: boolean;
  encryptionKeyConfigured: boolean;
  /** The bridge redirect URI. Throws when publicBaseUrl is missing or invalid. */
  redirectUri(): string;
  platform(platform: SocialPlatform): PlatformStatus;
  /** LinkedIn Pages app (separate from personal LinkedIn app). Throws when not configured. */
  linkedinPages(): Promise<ProviderApp>;
  /** Resolve app credentials, including the client secret. Throws when not configured. */
  app(platform: SocialPlatform | "linkedinPages"): Promise<ProviderApp>;
  keyring(): Promise<TokenKeyring>;
  r2(): Promise<R2Config>;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function hasValue(value: unknown): boolean {
  if (value == null || value === "") return false;
  if (typeof value === "string") return value.trim().length > 0;
  return typeof value === "object";
}

function int(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** 0 = off, else 24 to 720. A value the settings form would refuse (written another way) goes to the nearest limit, or the default. Pure. */
export function handExpiryHours(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return HAND_EXPIRY_DEFAULT;
  return value === 0 ? 0 : Math.min(HAND_EXPIRY_MAX, Math.max(HAND_EXPIRY_MIN, value));
}

const DELEGATABLE_SCOPE = /^(own|company:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The saved allowlist: `own` and `company:<uuid>` only, lower case, deduplicated. Anything else (or no list) is the empty list (no scope). Pure. */
export function parseDelegatableScopes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const keys = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase());
  return [...new Set(keys.filter((v) => DELEGATABLE_SCOPE.test(v)))];
}

/**
 * The allowlist as the host settings form holds it. Read straight from the
 * form, never from company Preferences; a failed read is the empty list, so no
 * scope can have a delegated approver (fail closed).
 */
export async function readDelegatableScopes(ctx: PluginContext, companyId: string): Promise<string[]> {
  try {
    const value = await ctx.config.get(companyId);
    return parseDelegatableScopes(value && typeof value === "object" ? (value as Record<string, unknown>).delegatableScopes : undefined);
  } catch (error) {
    ctx.logger.warn("Social settings unreadable; no scope can have a delegated approver", { companyId, error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

export function splitScopes(value: string | null): string[] | null {
  if (!value) return null;
  const scopes = value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  return scopes.length ? scopes : null;
}

/** Host names from a settings list; a pasted URL counts as its host. Unreadable entries are dropped. */
function mediaHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const text = typeof entry === "string" ? entry.trim() : "";
    if (!text) return [];
    try {
      return [new URL(text.includes("://") ? text : `https://${text}`).hostname];
    } catch {
      return [];
    }
  });
}

/**
 * Which settings hold a platform's app credentials. TikTok has a sandbox app with its own key pair:
 * `useSandbox: true` switches to `sandboxClientId` / `sandboxClientSecret`. Off (the default): production.
 */
function credentialKeys(platform: SocialPlatform, p: Record<string, unknown>): { id: string; secret: string } {
  if (platform === "tiktok" && p.useSandbox === true) return { id: "sandboxClientId", secret: "sandboxClientSecret" };
  return { id: "clientId", secret: "clientSecret" };
}

export function socialConfigFrom(ctx: PluginContext, companyId: string, raw: Record<string, unknown>, uiBase: string | null = null): SocialConfig {
  const secrets = new SecretResolver(ctx, companyId, raw);
  let publicBaseUrl: string | null = null;
  let publicBaseUrlError: string | null = null;
  try {
    publicBaseUrl = requirePublicBaseUrl(raw.publicBaseUrl);
  } catch (error) {
    publicBaseUrlError = error instanceof Error ? error.message : String(error);
  }
  const platforms = obj(raw.platforms);
  const r2Raw = obj(raw.r2);
  const r2Configured = Boolean(
    str(r2Raw.accountId) && str(r2Raw.bucket) && str(r2Raw.accessKeyId) && hasValue(r2Raw.secretAccessKey) && str(r2Raw.publicMediaBaseUrl),
  );
  let keyringPromise: Promise<TokenKeyring> | null = null;

  const platformStatus = (platform: SocialPlatform): PlatformStatus => {
    const p = obj(platforms[platform]);
    const keys = credentialKeys(platform, p);
    const clientId = str(p[keys.id]);
    const hasSecret = hasValue(p[keys.secret]);
    const missing: string[] = [];
    if (NEEDS_APP_CREDENTIALS[platform]) {
      if (!clientId) missing.push(`platforms.${platform}.${keys.id}`);
      if (!hasSecret) missing.push(`platforms.${platform}.${keys.secret}`);
    }
    return {
      platform,
      configured: missing.length === 0,
      clientId,
      hasSecret,
      apiVersion: str(p.apiVersion) ?? DEFAULT_API_VERSION[platform] ?? null,
      scopes: splitScopes(str(p.scopes)),
      missing,
    };
  };

  const linkedinPagesStatus = (): PlatformStatus => {
    const p = obj(platforms.linkedinPages);
    const clientId = str(p.clientId);
    const hasSecret = hasValue(p.clientSecret);
    const missing: string[] = [];
    if (!clientId) missing.push("platforms.linkedinPages.clientId");
    if (!hasSecret) missing.push("platforms.linkedinPages.clientSecret");
    return {
      platform: "linkedin",
      configured: missing.length === 0,
      clientId,
      hasSecret,
      apiVersion: str(p.apiVersion) ?? null,
      scopes: null,
      missing,
    };
  };

  return {
    companyId,
    raw,
    saved: Object.keys(raw).length > 0,
    publicBaseUrl,
    publicBaseUrlError,
    timezone: str(raw.timezone) ?? DEFAULT_TIMEZONE,
    allowAgentReplies: raw.allowAgentReplies === true,
    readinessEscalation: raw.readinessEscalation === true,
    handPostExpiryHours: handExpiryHours(raw.handPostExpiryHours),
    delegatableScopes: parseDelegatableScopes(raw.delegatableScopes),
    approvalBaseUrl: (str(raw.approvalBaseUrl) ?? DEFAULT_APPROVAL_BASE).replace(/\/+$/, ""),
    approvalBaseUrlSet: Boolean(str(raw.approvalBaseUrl)),
    blueskyDefaultPds: str(obj(platforms.bluesky).defaultPdsUrl) ?? DEFAULT_BLUESKY_PDS,
    mastodonDefaultInstance: str(obj(platforms.mastodon).defaultInstance),
    r2Configured,
    encryptionKeyConfigured: hasValue(raw.encryptionKey),
    redirectUri() {
      if (!publicBaseUrl) throw new Error(publicBaseUrlError ?? "Public base URL is not set in the Social plugin settings.");
      if (!uiBase) throw new Error("The Social callback address is not known yet. Open the Social page once, then try again.");
      return bridgeRedirectUri(publicBaseUrl, uiBase);
    },
    platform: platformStatus,
    async linkedinPages() {
      const status = linkedinPagesStatus();
      if (!status.configured) {
        throw new Error(`${LINKEDIN_PAGES_LABEL} is not configured. Add ${status.missing.join(" and ")} in the Social plugin settings.`);
      }
      const clientSecret = await secrets.require("platforms.linkedinPages.clientSecret", "LinkedIn Pages app client secret");
      return {
        platform: "linkedin",
        clientId: status.clientId!,
        clientSecret,
        apiVersion: status.apiVersion ?? undefined,
      };
    },
    async app(platform) {
      if (platform === "linkedinPages") {
        return this.linkedinPages();
      }
      const status = platformStatus(platform as SocialPlatform);
      if (!NEEDS_APP_CREDENTIALS[platform as SocialPlatform]) {
        return { platform: platform as SocialPlatform, clientId: "", apiVersion: status.apiVersion ?? undefined };
      }
      if (!status.configured) {
        throw new Error(`${PLATFORM_LABELS[platform as SocialPlatform]} is not configured. Add ${status.missing.join(" and ")} in the Social plugin settings.`);
      }
      const secretKey = credentialKeys(platform as SocialPlatform, obj(platforms[platform])).secret;
      const clientSecret = await secrets.require(`platforms.${platform}.${secretKey}`, `${PLATFORM_LABELS[platform as SocialPlatform]} client secret`);
      return {
        platform: platform as SocialPlatform,
        clientId: status.clientId!,
        clientSecret,
        apiVersion: status.apiVersion ?? undefined,
        scopes: status.scopes ?? undefined,
        ...(platform === "tiktok" ? { verifiedMediaHosts: mediaHosts(obj(platforms.tiktok).verifiedMediaHosts) } : {}),
        ...(platform === "pinterest" ? { useSandbox: obj(platforms.pinterest).useSandbox === true } : {}),
      };
    },
    keyring() {
      if (!keyringPromise) {
        keyringPromise = (async () => {
          const secret = await secrets.get("encryptionKey");
          if (!secret) {
            throw new TokenKeyError("The token encryption key is not set. Add it in the Social plugin settings before connecting accounts.");
          }
          const version = int(raw.encryptionKeyVersion, 1);
          const previous: Array<{ version: number; secret: string }> = [];
          if (hasValue(raw.previousEncryptionKey)) {
            const prevSecret = await secrets.get("previousEncryptionKey");
            const prevVersion = int(raw.previousEncryptionKeyVersion, Math.max(1, version - 1));
            if (prevSecret && prevVersion !== version) previous.push({ version: prevVersion, secret: prevSecret });
          }
          return buildKeyring({ purpose: "social", companyId, secret, version, previous });
        })();
        keyringPromise.catch(() => {
          keyringPromise = null;
        });
      }
      return keyringPromise;
    },
    async r2() {
      if (!r2Configured) {
        throw new Error("Cloudflare R2 is not configured. Fill in the R2 section of the Social plugin settings.");
      }
      const secretAccessKey = await secrets.require("r2.secretAccessKey", "R2 secret access key");
      const publicMediaBaseUrl = str(r2Raw.publicMediaBaseUrl)!.replace(/\/+$/, "");
      if (!/^https:\/\//i.test(publicMediaBaseUrl)) throw new Error("R2 public media URL must start with https://");
      return {
        accountId: str(r2Raw.accountId)!,
        bucket: str(r2Raw.bucket)!,
        accessKeyId: str(r2Raw.accessKeyId)!,
        secretAccessKey,
        publicBaseUrl: publicMediaBaseUrl,
      };
    },
  };
}

/** Load company config. Always pass the company id, including inside jobs. */
export async function loadSocialConfig(ctx: PluginContext, companyId: string): Promise<SocialConfig> {
  let raw: Record<string, unknown> = {};
  try {
    const value = await ctx.config.get(companyId);
    raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch (error) {
    ctx.logger.info("Social config could not be read", { companyId, error: error instanceof Error ? error.message : String(error) });
    raw = {};
  }
  const config = socialConfigFrom(ctx, companyId, raw, await pluginUiBase(ctx));
  // Company preferences win over the old host-form values (kit precedence). A failed read keeps what the host form said.
  try {
    const prefs = await readPreferences(ctx, companyId, SOCIAL_PREFERENCES);
    if (validTimezone(prefs.timezone)) config.timezone = prefs.timezone;
    if (typeof prefs.allowAgentReplies === "boolean") config.allowAgentReplies = prefs.allowAgentReplies;
  } catch (error) {
    ctx.logger.info("Social preferences could not be read", { companyId, error: error instanceof Error ? error.message : String(error) });
  }
  return config;
}

/** Public R2 host of the configured media domain (used to trust media URLs). */
export function r2PublicHost(config: SocialConfig): string | null {
  const url = str(obj(config.raw.r2).publicMediaBaseUrl);
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}
