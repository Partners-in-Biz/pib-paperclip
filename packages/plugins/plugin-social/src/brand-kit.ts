/**
 * Client brand kit lookup for Social over the CRM event bus (kit's `requestBrandKit`).
 * Keeps Social's playbook (`get-playbook`) and reviewer gate (`record-review-verdict`)
 * aligned with the client's CRM brand profile (colours, fonts, voice, audience, tone
 * examples, and banned words) without manual copying.
 *
 * Gracefully returns `null` for own work, when the CRM has no profile, or when the
 * worker bus is not wired (such as isolated unit tests that do not boot the event bus).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  brandKitPrompt,
  registerBrandKitReplies,
  requestBrandKit,
  type BrandKit,
  type BrandKitResult,
  type BrandKitTarget,
  type ClientScope,
} from "@partnersinbiz/pib-plugin-kit";

export const SOCIAL_BRAND_KIT_TIMEOUT_MS = 4_000;

export type SocialBrandKitReader = (
  ctx: Pick<PluginContext, "events">,
  target: BrandKitTarget,
) => Promise<BrandKitResult>;

export interface SocialBrandKitView {
  kit: BrandKit;
  promptText: string;
}

const registeredContexts = new WeakSet<object>();

/** Subscribe Social to CRM brand-kit replies at worker setup. Idempotent. */
export function registerSocialBrandKit(ctx: Pick<PluginContext, "events">): void {
  if (!ctx?.events) return;
  registerBrandKitReplies(ctx);
  registeredContexts.add(ctx);
}

/**
 * Read a client's brand kit from the CRM. Returns `null` for own work or when the CRM
 * does not return a kit, so callers degrade cleanly instead of blocking posting.
 */
export async function readClientBrandKit(
  ctx: Pick<PluginContext, "events">,
  companyId: string,
  scope: ClientScope,
  reader?: SocialBrandKitReader,
): Promise<SocialBrandKitView | null> {
  if (!scope) return null;
  if (!reader && !registeredContexts.has(ctx)) return null;
  try {
    const read = reader ?? requestBrandKit;
    const result = await read(ctx, {
      companyId,
      client: { kind: scope.kind, ref: scope.id },
      timeoutMs: SOCIAL_BRAND_KIT_TIMEOUT_MS,
    });
    if (result.status !== "read") return null;
    return { kit: result.kit, promptText: brandKitPrompt(result.kit) };
  } catch {
    return null;
  }
}
