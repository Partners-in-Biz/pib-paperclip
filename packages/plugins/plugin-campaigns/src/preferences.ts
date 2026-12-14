import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  definePreferences,
  describePreferences,
  readPreferences,
  savePreferences,
  type PreferencesActionContext,
  type PreferenceValue,
} from "@partnersinbiz/pib-plugin-kit";

/** The instance's own company (PAR) keeps the old defaults; every other company reads neutral ones. */
const OWN_COMPANY_PREFIX = "PAR";

/** What a company owner or admin edits on the Campaigns page. Everything else stays in the host form. */
export const campaignsPreferences = definePreferences({
  id: "campaigns",
  fields: {
    timezone: {
      type: "string",
      label: "Timezone",
      help: "Also the clock the SMS and WhatsApp send windows use, e.g. Africa/Johannesburg.",
      default: "Africa/Johannesburg",
      legacy: "timezone",
      max: 64,
    },
    defaultFromName: {
      type: "string",
      label: "Default sender name",
      help: "Shown as the sender when a campaign and its sender identity have no name of their own.",
      default: ({ companyName }) => companyName,
      legacy: "defaultFromName",
      max: 120,
    },
    ownBrands: {
      type: "text",
      label: "Our own brands",
      help: "CRM companies that are ours, not clients. Add or remove one on that company's own Campaigns page (Mark as one of our own brands). One per line: the CRM company id, then its name; only the id counts. Their campaigns show on this page under the brand, go out as the brand, and are approved like our own campaigns (no client's written yes).",
      default: "",
      max: 5000,
    },
    // Automatic pause (plan PAR-9192 rev. 2, 5.3; defaults from Peet's Q6 answer). Rates in hundredths of a percent:
    // preference fields hold whole numbers only.
    autoPauseMinSends: {
      type: "int",
      label: "Automatic pause: sends before it can trip",
      help: "Both measures (one campaign since launch, one sender over the last 7 days) wait for at least this many sends.",
      default: 50,
      min: 1,
      max: 100000,
    },
    autoPauseHardBounceBp: {
      type: "int",
      label: "Automatic pause: hard bounce limit (hundredths of a percent)",
      help: "500 = 5%. Above it the campaign (or every running campaign of the sender) pauses, and only a person resumes it.",
      default: 500,
      min: 1,
      max: 10000,
    },
    autoPauseComplaintBp: {
      type: "int",
      label: "Automatic pause: spam complaint limit (hundredths of a percent)",
      help: "30 = 0.3%.",
      default: 30,
      min: 1,
      max: 10000,
    },
    autoPauseOptOutBp: {
      type: "int",
      label: "Automatic pause: opt-out limit (hundredths of a percent)",
      help: "200 = 2%.",
      default: 200,
      min: 1,
      max: 10000,
    },
  },
  ownCompanyPins: { defaultFromName: "Partners in Biz" },
  isOwnCompany: async (ctx, companyId) => (await ctx.companies.get(companyId))?.issuePrefix === OWN_COMPANY_PREFIX,
});

export const readCampaignPreferences = (ctx: PluginContext, companyId: string) => readPreferences(ctx, companyId, campaignsPreferences);

export async function preferencesLoad(ctx: PluginContext, companyId: string) {
  return { fields: describePreferences(campaignsPreferences), values: await readCampaignPreferences(ctx, companyId) };
}

export const preferencesSave = (ctx: PluginContext, context: PreferencesActionContext, patch: Record<string, PreferenceValue | null>) =>
  savePreferences(ctx, context, campaignsPreferences, patch);
