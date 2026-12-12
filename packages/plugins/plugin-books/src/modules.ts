/**
 * Module switch (Setup plugin) for Books & KDP.
 * When a company switches the `books` module off in Setup, jobs skip that company and the sidebar hides.
 * No choice saved = enabled.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { isModuleEnabled } from "@partnersinbiz/pib-plugin-kit";
import { PLUGIN_ID } from "./namespace.js";

export const MODULE_OFF_MESSAGE = "Books & KDP is switched off for this company. Turn it on in Setup.";

/** False only when the company switched the Books & KDP module off in Setup. */
export function booksOn(ctx: PluginContext, companyId: string): Promise<boolean> {
  return isModuleEnabled(ctx, companyId, PLUGIN_ID);
}
