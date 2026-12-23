import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  definePreferences,
  describePreferences,
  readPreferences,
  savePreferences,
  type PreferencesActionContext,
  type PreferenceValue,
} from "@partnersinbiz/pib-plugin-kit";
import { gateFromPreferences } from "./outreach-editor.js";
import { LOCAL_BOARD_USER_ID } from "./owner.js";

export const EMAIL_BASIS_GATES = ["off", "warn", "enforce"] as const;
export type EmailBasisGate = (typeof EMAIL_BASIS_GATES)[number];

/** Anything unknown is `off` (the default); the preference store only accepts the three values. */
export function parseEmailBasisGate(value: unknown): EmailBasisGate {
  return (EMAIL_BASIS_GATES as readonly unknown[]).includes(value) ? (value as EmailBasisGate) : "off";
}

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
    // W1-08 (plan PAR-20807 rev 3, section 7): the address every marketing email names (POPIA, CAN-SPAM, PECR). Empty by default.
    postalAddress: {
      type: "text",
      label: "Postal address for the email footer",
      help: "Printed in the footer of every marketing email, with who sent it and where we got the person's details. A cold (icp) campaign, and any company whose email gate is warn or enforce, cannot ask for approval or launch without it.",
      default: "",
      max: 300,
    },
    // W1-07 (plan PAR-20807 rev 3, section 7 and 14 note 7): one default, `off`, everywhere. Only the company owner changes it.
    emailBasisGate: {
      type: "enum",
      label: "Email gate: lawful basis per country",
      help: "off: the audience is as before. warn: the same people get it, and the approval and the People tab count who the rules would leave out. enforce: they are left out. Only the company owner changes this.",
      default: "off",
      options: EMAIL_BASIS_GATES,
    },
    // W1-20 (plan PAR-20807 rev 3, section 5.2 step 4): the Leads tab on a campaign that has an ICP. Off by default.
    leadsTab: {
      type: "bool",
      label: "Leads tab (lead review)",
      help: "Shows a Leads tab on a campaign linked to an ICP, where a person reviews the candidates Prospecting found and rejects some or accepts a tranche. Needs the Prospecting plugin. Nothing is sent or bought from it.",
      default: false,
    },
  },
  ownCompanyPins: { defaultFromName: "Partners in Biz" },
  isOwnCompany: async (ctx, companyId) => (await ctx.companies.get(companyId))?.issuePrefix === OWN_COMPANY_PREFIX,
});

export const readCampaignPreferences = (ctx: PluginContext, companyId: string, options: { strict?: boolean } = {}) => readPreferences(ctx, companyId, campaignsPreferences, options);

/**
 * The email gate for a company. `strict` (an icp campaign): a failed read throws, so the caller fails closed (S6);
 * otherwise a failed read is `off`, today's answer.
 */
export async function readEmailBasisGate(ctx: PluginContext, companyId: string, options: { strict?: boolean } = {}): Promise<EmailBasisGate> {
  const values = await readPreferences(ctx, companyId, campaignsPreferences, { strict: options.strict === true });
  return parseEmailBasisGate(values.emailBasisGate);
}

/** The Leads tab switch. A failed read is off: the tab only ever hides. */
export async function readLeadsTab(ctx: PluginContext, companyId: string): Promise<boolean> {
  try {
    return (await readPreferences(ctx, companyId, campaignsPreferences)).leadsTab === true;
  } catch {
    return false;
  }
}

export async function preferencesLoad(ctx: PluginContext, context: PreferencesActionContext, companyId: string) {
  const locked: readonly string[] = (await ownerOnlyRefusal(ctx, { ...context, companyId })) ? OWNER_ONLY_FIELDS : [];
  const fields = describePreferences(campaignsPreferences).map((field) => (locked.includes(field.id) ? { ...field, disabled: true } : field));
  return { fields, values: await readCampaignPreferences(ctx, companyId) };
}

/** Preferences only the company owner changes (an admin may change the rest). */
const OWNER_ONLY_FIELDS = ["emailBasisGate"] as const;

/**
 * Saves the form. The email gate goes through the rules editor's rule (W1-10, `outreach-editor.ts`): owner only, a
 * tighter gate is saved with an audit row, a looser one is taken out of the patch and waits for the owner's card
 * (`pending` in the result).
 */
export async function preferencesSave(ctx: PluginContext, context: PreferencesActionContext, patch: Record<string, PreferenceValue | null>) {
  const touched = OWNER_ONLY_FIELDS.filter((id) => patch && typeof patch === "object" && Object.hasOwn(patch, id));
  if (touched.length === 0) return savePreferences(ctx, context, campaignsPreferences, patch);
  const refusal = await ownerOnlyRefusal(ctx, context);
  if (refusal) return { ok: false as const, error: refusal };
  const gate = await gateFromPreferences(ctx, context, patch);
  if ("error" in gate) return { ok: false as const, error: gate.error };
  const pending = gate.outcome.status === "pending" ? { auditId: gate.outcome.auditId, detail: gate.outcome.detail } : null;
  if (Object.keys(gate.rest).length === 0) {
    const values = await readCampaignPreferences(ctx, String(context.companyId));
    return { ok: true as const, values, previous: values, pending };
  }
  const saved = await savePreferences(ctx, context, campaignsPreferences, gate.rest as Record<string, PreferenceValue | null>);
  return saved.ok ? { ...saved, pending } : saved;
}

/** Null when the caller is the company owner (or the local board); else why not. Fails closed on a failed role read. */
export async function ownerOnlyRefusal(ctx: PluginContext, context: PreferencesActionContext, what = "change the email gate"): Promise<string | null> {
  const companyId = typeof context.companyId === "string" ? context.companyId.trim() : "";
  const userId = context.actor?.type === "user" && typeof context.actor.userId === "string" ? context.actor.userId.trim() : "";
  if (!companyId || !userId) return `Only the company owner can ${what}`;
  if (userId === LOCAL_BOARD_USER_ID) return null;
  try {
    const members = await ctx.access.members.list({ companyId });
    const role = members.find((m) => m.principalType === "user" && m.principalId === userId && m.status === "active")?.membershipRole;
    return role === "owner" ? null : `Only the company owner can ${what}`;
  } catch {
    return "Cannot verify your role";
  }
}
