/** Renews signed account picture links before they expire (part of the hourly `refresh-tokens` job). */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { envFor, toProviderAccount } from "./accounts.js";
import { avatarExpiresAt } from "./avatar-url.js";
import type { SocialConfig } from "./config.js";
import { accountsWithAvatar, setAccountAvatar } from "./db.js";
import { providerFor } from "./oauth/registry.js";
import { isSocialPlatform } from "./platforms.js";

const RENEW_BEFORE_MS = 48 * 60 * 60 * 1000;

export async function refreshCompanyAvatars(ctx: PluginContext, config: SocialConfig, now = new Date()): Promise<number> {
  const due = (await accountsWithAvatar(ctx, config.companyId)).filter((row) => {
    const expires = avatarExpiresAt(row.avatar_url);
    return expires !== null && expires <= now.getTime() + RENEW_BEFORE_MS;
  });
  if (due.length === 0) return 0;
  const keyring = await config.keyring();
  let renewed = 0;
  for (const row of due) {
    if (!isSocialPlatform(row.platform)) continue;
    const provider = providerFor(row.platform);
    if (!provider.avatar) continue;
    try {
      const account = toProviderAccount(row, keyring);
      const url = await provider.avatar(await envFor(config, row.platform, account.meta), account);
      // No link in the answer: keep what is saved and ask again next hour.
      if (!url) continue;
      await setAccountAvatar(ctx, row.id, url);
      renewed += 1;
    } catch (error) {
      // A picture never marks an account broken; the token checks do that.
      ctx.logger.warn("Social account picture refresh failed", { accountId: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return renewed;
}
