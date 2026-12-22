/**
 * Campaigns and the Mailbox.
 *
 * - An active email campaign sends each due step through the kit outbox
 *   (`mail.send.requested`, key `campaigns:step:<enrollmentId>:<position>`,
 *   context kind `campaign_step`). `mail.send.result` records a `sent` step
 *   event (per variant) and moves the contact on; a permanent failure opens
 *   an issue. The `redeliver-mail` job re-emits unanswered requests.
 * - `mail.received` from a contact we emailed records a `reply`, `bounce` or
 *   `unsubscribe` step event and, with Jev, acts on it: stop, suppress, push
 *   or open an issue for the campaign's agent (else the Account Manager).
 *   A reply is matched to its step by the send context the Mailbox linked (a Gmail
 *   send), else by the Reply-To mailbox it arrived at plus the send it answers (a
 *   send through the email provider has no thread or Message-ID to link by: its
 *   `sent` event keeps the Reply-To, the address and the subject), else by the sender.
 * - Campaign email is marketing (`marketing: true`): the Mailbox skips
 *   suppressed addresses and adds List-Unsubscribe. An unsubscribe reply is
 *   announced as `contact.suppressed` so the CRM and the Mailbox stop too.
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  configSaved,
  createWorkIssue,
  type WakeActor,
  decide,
  enqueue,
  PIB_PLUGINS,
  isModuleEnabled,
  outboxStatus,
  getCrmCompany,
  mailSenderFields,
  coldTimeZones,
  type ColdSend,
  MAIL_EVENTS,
  receiveOnce,
  redeliver,
  settleOutbox,
  shouldAct,
  type MailReceived,
  type MailSendRequested,
  type MailSendResult,
  type OutboxRow,
  type SuppressionReason,
} from "@partnersinbiz/pib-plugin-kit";
import {
  abEvents,
  enrollmentById,
  enrollmentsForContacts,
  enrollmentsWithFailedSend,
  getCampaign,
  insertStepEventOnce,
  isSuppressed,
  latestSends,
  listSteps,
  mergeValuesForEmail,
  sendsToAddress,
  markDecisionActed,
  noteOutboxError,
  pushEnrollmentDue,
  saveEnrollment,
  stopEnrollment,
  stopEnrollmentsForSender,
  type SentEvent,
  claimColdStep,
  coldFollowUpsDue,
  contactBasisSource,
  contactCountry,
  deferColdStep,
  dropUnsentRequest,
  hasSentStep,
  releaseStrandedSteps,
  stopColdEnrollment,
  unappliedColdKeys,
} from "./db.js";
import {
  abSuggestion,
  advanceEnrollment,
  campaignAddress,
  campaignMailKey,
  campaignSenderKey,
  campaignSuppressionReason,
  campaignReplyPlan,
  clientPrefix,
  isReplyKind,
  personalize,
  pushDate,
  REPLY_KIND_LABELS,
  stepChannel,
  stepFor,
  textToHtml,
  type AbSuggestion,
  type CampaignDraft,
  type CampaignStepDraft,
  type EnrollmentDraft,
  type PersonalVars,
  type ReplyKind,
} from "./domain.js";
import { CHANNEL_LABELS } from "./channels.js";
import { isColdCampaign, isOutboundContact } from "./client-exclusion.js";
import { coldStepRefusal, laneDayEnd } from "./cold-lane.js";
import { jevConfigFor, REPLY_QUESTIONS, replyState } from "./jev.js";
import { appendHtmlFooter, emailFooter, unsubscribeLinks } from "./links.js";
import { readCampaignPreferences, readEmailBasisGate } from "./preferences.js";
import { launchAudience } from "./audience.js";
import { renderGaps } from "./merge.js";
import { firstHeldLog } from "./messaging.js";
import { PLUGIN_ID } from "./namespace.js";
import { replyOrigin, sendFailedOrigin } from "./origins.js";
import { assigneeFields, workOwner } from "./owner.js";
import { projectForCampaign } from "./projects.js";
import { recipientKind, recipientRef, recipientsByEmail, resolveRecipient } from "./recipient.js";
import { resolveEmailSender, senderDisplayName, type EmailSender } from "./sender.js";
import { announceSuppression, suppressAddress, suppressionPayload } from "./suppress.js";
import { afterNegativeEvent } from "./auto-pause.js";
import { saveSendRecord } from "./drive.js";

const ORIGIN = `plugin:${PLUGIN_ID}` as const;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** Campaign work goes to the campaign's agent while it runs, else the Account Manager (then the Operator, then the owner). */
export async function campaignAssignee(ctx: PluginContext, companyId: string, campaign: Pick<CampaignDraft, "ownerAgentId"> | null): Promise<{ assigneeAgentId?: string; assigneeUserId?: string }> {
  return assigneeFields(await workOwner(ctx, companyId, campaign ?? { ownerAgentId: null }));
}

export async function openIssueOnce(
  ctx: PluginContext,
  input: { companyId: string; originId: string; title: string; description: string; assignee: { assigneeAgentId?: string; assigneeUserId?: string }; wakeReason: string; projectId?: string; wakeActor?: WakeActor },
): Promise<string> {
  try {
    const existing = await ctx.issues.list({ companyId: input.companyId, originKind: ORIGIN, originId: input.originId, limit: 1 });
    if (existing[0]) return existing[0].id;
  } catch {
    // best effort
  }
  const issue = await createWorkIssue(ctx, {
    companyId: input.companyId,
    title: input.title.slice(0, 200),
    description: input.description,
    originKind: ORIGIN,
    originId: input.originId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...input.assignee,
    wakeActor: input.wakeActor,
    wakeReason: input.wakeReason,
  });
  return issue.id;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/**
 * Merge values for a contact: name, first and last name, email, their company (or the client company), and the
 * campaign's own fields for their address (`custom`). A values read that fails leaves `custom` out, so the tokens stay
 * as typed and the send guard holds the message.
 */
export async function personalVars(
  ctx: PluginContext,
  companyId: string,
  campaign: (Pick<CampaignDraft, "clientKind" | "clientName"> & { id?: string }) | null,
  contact: { name: string; emails?: string[] | null; account_ids?: string[] | null } | null,
): Promise<PersonalVars> {
  if (!contact) return { name: "" };
  const accountId = contact.account_ids?.[0];
  const company = accountId ? (await getCrmCompany(ctx, ctx.db.namespace, companyId, accountId).catch(() => null))?.name ?? null : null;
  const email = campaignAddress(contact.emails);
  let custom: Record<string, string> | undefined;
  if (campaign?.id && email) {
    try {
      custom = await mergeValuesForEmail(ctx, companyId, campaign.id, email);
    } catch (error) {
      ctx.logger.warn("Campaign merge values could not be read; messages that use them are held", { campaignId: campaign.id, error: message(error) });
    }
  }
  return { name: contact.name, email, company: company ?? (campaign?.clientKind === "company" ? campaign.clientName : null), ...(custom ? { custom } : {}) };
}

/** A step with its subject and body filled in for one contact. */
export function personalStep(step: CampaignStepDraft, vars: PersonalVars): CampaignStepDraft {
  return { ...step, subject: personalize(step.subject, vars), body: personalize(step.body, vars) };
}

export interface ComposedEmail {
  subject: string;
  text: string;
  html: string;
  /** The page a person unsubscribes on, or null when none can be built yet. */
  landing: string | null;
  /** The RFC 8058 address, or null while no front-door rule is saved. */
  oneClick: string | null;
  /** What could not be filled in for this contact (`renderGaps`): never send it while this is not empty. */
  gaps: string[];
}

/** The two facts the legal footer adds (W1-08): the company's postal address and where we got this person's details. Never throws. */
async function footerFacts(ctx: PluginContext, companyId: string, contact: { id?: string } | null): Promise<{ postalAddress: string | null; source: string | null }> {
  const postalAddress = await readCampaignPreferences(ctx, companyId).then((values) => (typeof values.postalAddress === "string" ? values.postalAddress.trim() || null : null)).catch(() => null);
  const id = contact?.id;
  const source = id && !id.startsWith("member:") ? await contactBasisSource(ctx, companyId, id) : null;
  return { postalAddress, source };
}

/**
 * The email a contact receives for a step: subject and body with their name
 * filled in, and the footer that says who sent it and how to stop (plus the
 * unsubscribe link, when one can be built). The same text the approver previews.
 */
export async function composeEmail(
  ctx: PluginContext,
  input: { companyId: string; step: CampaignStepDraft; contact: { id?: string; name: string; emails?: string[] | null; account_ids?: string[] | null } | null; email: string; senderKey: string; senderName: string; campaign: CampaignDraft },
): Promise<ComposedEmail> {
  const { step } = input;
  const links = await unsubscribeLinks(ctx, input.companyId, { email: input.email, senderKey: input.senderKey });
  const vars = { ...(await personalVars(ctx, input.companyId, input.campaign, input.contact)), unsubscribeUrl: links.landing };
  const bodyText = personalize(step.body, vars);
  const footer = emailFooter({ senderName: input.senderName, link: links.landing, ...(await footerFacts(ctx, input.companyId, input.contact)) });
  const text = `${bodyText}${footer.text}`;
  const html = step.htmlBody
    ? appendHtmlFooter(personalize(step.htmlBody, vars), footer.html)
    : `${textToHtml(bodyText)}\n${footer.html}`;
  const subject = personalize(step.subject, vars);
  return { subject, text, html, landing: links.landing, oneClick: links.oneClick, gaps: renderGaps([subject, text, html], step, vars.custom) };
}

export interface HandSentEmail {
  subject: string;
  /** The text to send as written: the body for this contact and the footer that says who we are and how to opt out. */
  text: string;
  /** This person's unsubscribe link, or null when none can be built (the footer then says reply STOP only). */
  link: string | null;
  /** What could not be filled in (`renderGaps`). Not empty: the text still has a {{token}}, so nobody may send it. */
  gaps: string[];
}

/**
 * The email an agent sends by hand: a step issue (delivery `issue`) or a step whose
 * automatic send failed. It is the same text an automatic send carries, footer and
 * personal unsubscribe link included, so an email sent by hand also says who we are
 * and how to opt out (POPIA, CPA). Never throws: without an address to sign a link
 * for, or when the link cannot be built, the footer says reply STOP only.
 */
export async function handSentEmail(
  ctx: PluginContext,
  input: { companyId: string; campaign: CampaignDraft | null; step: CampaignStepDraft; contact: { id?: string; name: string; emails?: string[] | null; account_ids?: string[] | null } | null },
): Promise<HandSentEmail> {
  const { companyId, campaign, step, contact } = input;
  const senderName = await senderDisplayName(ctx, companyId, campaign);
  const to = campaignAddress(contact?.emails);
  if (campaign && to) {
    try {
      const composed = await composeEmail(ctx, { companyId, step, contact, email: to, senderKey: campaignSenderKey(campaign), senderName, campaign });
      return { subject: composed.subject, text: composed.text, link: composed.landing, gaps: composed.gaps };
    } catch (error) {
      ctx.logger.info("The unsubscribe link could not be built for a hand-sent email; the footer says reply STOP only", { error: message(error) });
    }
  }
  try {
    const vars = await personalVars(ctx, companyId, campaign, contact);
    const subject = personalize(step.subject, vars);
    const text = `${personalize(step.body, vars)}${emailFooter({ senderName, link: null, ...(await footerFacts(ctx, companyId, contact)) }).text}`;
    return { subject, text, link: null, gaps: renderGaps([subject, text, step.htmlBody ? personalize(step.htmlBody, vars) : ""], step, vars.custom) };
  } catch (error) {
    // Never throws: a failure is a gap, so nobody is handed a text with a token in it.
    return { subject: step.subject, text: step.body, link: null, gaps: [`the message could not be filled in (${message(error)})`] };
  }
}

/** The line a person reads instead of a message that cannot be filled in for this contact. */
export function mergeGapNote(gaps: string[]): string {
  const fields = gaps.map((gap) => gap.replace(/\{\{|\}\}/g, ""));
  return `The value of the merge field ${fields.join(", ")} is missing for this contact (or cannot go in a link), so the text is not shown: add it with \`partnersinbiz.campaigns:set-campaign-merge-values\`. Never send the step with the field unfilled.`;
}

export type StepGateAnswer = "send" | "stop" | "hold";

/**
 * The gate at send time (W1-27, plan PAR-20807 rev 3, section 7; B2, B3, S6). For an icp campaign, a contact tagged
 * `outbound:*`, or a company whose email gate is `enforce`, each email step re-runs the audience for this one contact:
 * the basis verdict (per `emailBasisGate`), the W1-23 client rule and, for icp, an opt-out under any sender and the
 * domain rows. `send` when they are still in, `stop` when they are now left out, `hold` when a read failed (nothing is
 * sent and the enrollment stays as it is: icp and `outbound:*` fail closed). A manual campaign under `off` or `warn`
 * is today's answer: `send`, and the caller's own per-sender suppression check decides.
 */
export async function stepGate(
  ctx: PluginContext,
  input: { companyId: string; campaign: CampaignDraft; step: CampaignStepDraft; contactId: string; tags: readonly string[] },
): Promise<StepGateAnswer> {
  const cold = isColdCampaign(input.campaign) || isOutboundContact([...input.tags]);
  if (!cold) {
    const gate = await readEmailBasisGate(ctx, input.companyId).catch(() => "off" as const);
    if (gate !== "enforce") return "send";
  }
  let audience: Awaited<ReturnType<typeof launchAudience>> | null;
  try {
    audience = await launchAudience(ctx, input.companyId, input.campaign, [input.step], [input.contactId]);
  } catch (error) {
    if (!cold) throw error;
    ctx.logger.warn("Campaign step held: a gate read failed", { campaignId: input.campaign.id, error: message(error) });
    audience = null;
  }
  if (!audience || audience.rulesUnreadable) return "hold";
  return audience.eligible.some((contact) => contact.id === input.contactId) ? "send" : "stop";
}

/** A cold step (S5): every step of an icp campaign, and any step to a contact tagged `outbound:*`. */
export function isColdStep(campaign: Pick<CampaignDraft, "icpId"> | null, tags: readonly string[] | null | undefined): boolean {
  return Boolean(campaign && isColdCampaign(campaign)) || isOutboundContact(tags ?? []);
}

/**
 * Whether a step must be treated as cold before it is handed to a person. A contact who has left the CRM took the
 * `outbound:*` tag along, and a step that was put off has no request left that says it was cold: unknown counts as cold.
 * A list member never carries the tag.
 */
export function mayBeColdStep(campaign: Pick<CampaignDraft, "icpId"> | null, contactId: string, contact: { tags?: readonly string[] | null } | null): boolean {
  return isColdStep(campaign, contact?.tags) || (!contact && recipientKind(contactId) === "contact");
}

/** Why a step to a contact who is not in the CRM stops. */
export const CONTACT_GONE = "This contact is no longer in the CRM";

/**
 * A cold step that cannot go out stops the enrollment, with the reason on its history. Never an issue: whoever picked it
 * up would send cold mail from their own mailbox, outside the lane and its limits (S5-06).
 */
export async function stopColdStep(ctx: PluginContext, enrollment: EnrollmentDraft, reason: string): Promise<void> {
  // The reason first: after a crash here the step is still open, and stopping it again adds nothing twice.
  await insertStepEventOnce(ctx, {
    companyId: enrollment.companyId,
    campaignId: enrollment.campaignId,
    enrollmentId: enrollment.id,
    stepPosition: enrollment.stepPosition,
    eventType: "failed",
    variant: enrollment.variant,
    sourceKey: `cold-stopped:${campaignMailKey(enrollment.id, enrollment.stepPosition)}`,
    meta: { channel: "email", cold: true, why: reason.slice(0, 500) },
  });
  await stopColdEnrollment(ctx, enrollment);
  ctx.logger.warn("Cold campaign step stopped", { campaignId: enrollment.campaignId, enrollmentId: enrollment.id, step: enrollment.stepPosition, reason });
}

/** What the Mailbox needs to apply the cold window and caps, read fresh at each attempt. Throws when a read fails: nothing is requested then. */
async function coldSendFacts(ctx: PluginContext, campaign: CampaignDraft, enrollment: EnrollmentDraft, checkedAt: Date): Promise<ColdSend> {
  const facts = {
    timeZones: coldTimeZones(await contactCountry(ctx, enrollment.companyId, enrollment.contactId)),
    checkedAt: checkedAt.toISOString(),
    campaignId: campaign.id,
    enrollmentId: enrollment.id,
  };
  if (await hasSentStep(ctx, enrollment.id)) return { ...facts, step: "follow_up" };
  const cap = campaign.poolPolicy?.dailyCap;
  const due = await coldFollowUpsDue(ctx, enrollment.companyId, laneDayEnd(checkedAt).toISOString());
  return {
    ...facts,
    step: "first",
    poolDailyCap: typeof cap === "number" ? cap : null,
    followUpsDue: due.map((item) => ({ key: campaignMailKey(item.enrollmentId, item.stepPosition), enrollmentId: item.enrollmentId })),
  };
}

/**
 * Sends one due step of an active email campaign. A suppressed address stops
 * the enrollment, as does a contact the send-time gate now leaves out (`stepGate`); a contact without an address gets the usual step issue, or stops when the step is or may be cold; a
 * campaign with no sender (a client without a connected mailbox) sends nothing
 * and says so (`held`): its email must never go out as PiB.
 */
export async function sendCampaignStep(
  ctx: PluginContext,
  input: { campaign: CampaignDraft; enrollment: EnrollmentDraft; step: CampaignStepDraft; issueFallback: (note: string) => Promise<void>; sender?: EmailSender },
): Promise<"sent" | "stopped" | "issue" | "held"> {
  const { campaign, enrollment, step } = input;
  const contact = await resolveRecipient(ctx, enrollment.companyId, enrollment.contactId);
  const to = campaignAddress(contact?.emails);
  const cold = isColdStep(campaign, contact?.tags);
  if (!contact || !to) {
    if (mayBeColdStep(campaign, enrollment.contactId, contact)) {
      await stopColdStep(ctx, enrollment, contact ? "This contact has no email address in the CRM" : CONTACT_GONE);
      return "stopped";
    }
    await input.issueFallback("This contact has no email address in the CRM, so the step was not emailed. Reach them another way, then mark this issue done.");
    return "issue";
  }
  // S5-14: `to` was read just now and is the address the request carries, so what is checked here is what is sent.
  const refused = cold ? coldStepRefusal(campaign, contact.id, to) : null;
  if (refused) {
    await stopColdStep(ctx, enrollment, refused);
    return "stopped";
  }
  const sender = input.sender ?? (await resolveEmailSender(ctx, enrollment.companyId, campaign));
  if (!sender.ok) {
    if (firstHeldLog(`${campaign.id}:email:no-sender`)) ctx.logger.warn("Campaign email held: no sender", { campaignId: campaign.id, senderKey: sender.senderKey });
    return "held";
  }
  // A list member is only ever emailed by the sender whose list holds them; a suppressed address never.
  if ((contact.senderKey && contact.senderKey !== sender.senderKey) || (await isSuppressed(ctx, enrollment.companyId, to, sender.senderKey))) {
    await saveEnrollment(ctx, { ...enrollment, status: "stopped", nextDueAt: null });
    return "stopped";
  }
  // Before the checks are read, so the Mailbox never takes them for newer than they are.
  const checkedAt = new Date();
  const gate = await stepGate(ctx, { companyId: enrollment.companyId, campaign, step, contactId: contact.id, tags: contact.tags ?? [] });
  if (gate === "hold") {
    if (firstHeldLog(`${campaign.id}:email:gate-unreadable`)) ctx.logger.warn("Campaign email held: the gate could not be read", { campaignId: campaign.id });
    return "held";
  }
  if (gate === "stop") {
    await saveEnrollment(ctx, { ...enrollment, status: "stopped", nextDueAt: null });
    ctx.logger.info("Campaign email stopped: the send-time gate leaves this contact out", { campaignId: campaign.id, enrollmentId: enrollment.id, step: step.position });
    return "stopped";
  }
  const composed = await composeEmail(ctx, { companyId: enrollment.companyId, step, contact, email: to, senderKey: sender.senderKey, senderName: sender.fromName, campaign });
  if (composed.gaps.length > 0) {
    // A value is missing for this contact: nothing goes to the Mailbox, the step stays due and goes out once the value is added.
    if (firstHeldLog(`${campaign.id}:merge:${composed.gaps[0]}`)) ctx.logger.warn("Campaign email held: a merge field has no value for a contact", { campaignId: campaign.id, gaps: composed.gaps });
    return "held";
  }
  const key = campaignMailKey(enrollment.id, step.position);
  const payload: MailSendRequested = {
    key,
    ...mailSenderFields({ senderKey: sender.senderKey, fromAddress: sender.identity?.fromAddress ?? "", fromName: sender.fromName, replyTo: sender.replyTo }, { unsubscribeUrl: composed.oneClick }),
    to: [{ email: to, name: contact.name }],
    subject: composed.subject,
    text: composed.text,
    html: composed.html,
    threadId: enrollment.mailThreadId ?? null,
    inReplyToMessageId: enrollment.mailLastMessageId ?? null,
    context: {
      plugin: PLUGIN_ID,
      kind: "campaign_step",
      id: enrollment.id,
      clientKind: campaign.clientRef ? campaign.clientKind : null,
      clientRef: campaign.clientRef,
    },
    labels: ["PiB/Campaigns"],
    // Marketing: the Mailbox skips suppressed addresses and adds List-Unsubscribe.
    marketing: true,
    // Cold (W1-25, kit 0.44.0): an icp campaign's every step, and any contact tagged `outbound:*`. The Mailbox never
    // sends it through Resend/SES or the default account; in wave 1 it fails unless the company is in dry run.
    ...(cold ? { cold: true, coldSend: await coldSendFacts(ctx, campaign, enrollment, checkedAt) } : {}),
  };
  if (cold) return requestColdStep(ctx, enrollment, payload);
  const { created } = await enqueue(ctx, enrollment.companyId, MAIL_EVENTS.sendRequested, payload as unknown as { key: string } & Record<string, unknown>);
  await saveEnrollment(ctx, { ...enrollment, sendingKey: key });
  if (!created) {
    // Requested before and already answered: apply the stored answer instead of waiting forever.
    const existing = await outboxStatus(ctx, key);
    if (existing && existing.status !== "pending") {
      const stored = (existing.result ?? null) as MailSendResult | null;
      await applySendResult(ctx, existing, stored ?? { key, status: "failed", permanent: true, error: existing.last_error ?? "Send failed", context: payload.context });
    }
  }
  return "sent";
}

/**
 * Requests a cold step: `sending_key` first, then the request, and no write to the enrollment after it, because the answer
 * can arrive before `enqueue` returns. A crash between the two is undone by `releaseStrandedSteps`.
 */
async function requestColdStep(ctx: PluginContext, enrollment: EnrollmentDraft, payload: MailSendRequested): Promise<"sent" | "held"> {
  const { key } = payload;
  if (!(await claimColdStep(ctx, enrollment, key))) return "held";
  const request = () => enqueue(ctx, enrollment.companyId, MAIL_EVENTS.sendRequested, payload as unknown as { key: string } & Record<string, unknown>);
  if ((await request()).created) return "sent";
  const existing = await outboxStatus(ctx, key);
  if (existing && existing.status !== "pending") {
    const stored = (existing.result ?? null) as MailSendResult | null;
    await applySendResult(ctx, existing, stored ?? { key, status: "failed", permanent: true, error: existing.last_error ?? "Send failed", context: payload.context });
    return "sent";
  }
  // Left from an attempt that was put off just before a crash: its checks are old, so ask again with today's.
  // The Mailbox knows the key, so this cannot send twice.
  await dropUnsentRequest(ctx, key);
  await request();
  return "sent";
}

/** Addresses the Mailbox refused as suppressed (`suppressed` on its failed result). */
export function suppressedFromResult(result: MailSendResult): Array<{ email: string; reason: SuppressionReason; scope: "marketing" | "all" }> {
  const list = (result as MailSendResult & { suppressed?: unknown }).suppressed;
  if (!Array.isArray(list)) return [];
  const out: Array<{ email: string; reason: SuppressionReason; scope: "marketing" | "all" }> = [];
  for (const item of list) {
    const entry = record(item);
    if (typeof entry.email !== "string" || !entry.email.includes("@")) continue;
    const reason = (["unsubscribed", "bounced", "complained", "manual"] as const).find((r) => r === entry.reason) ?? "manual";
    out.push({ email: entry.email.toLowerCase(), reason, scope: entry.scope === "all" ? "all" : "marketing" });
  }
  return out;
}

function asSendResult(payload: unknown): MailSendResult | null {
  const body = record(payload);
  if (typeof body.key !== "string" || !body.key.startsWith("campaigns:step:")) return null;
  const context = record(body.context);
  if (context.plugin !== undefined && context.plugin !== PLUGIN_ID) return null;
  if (body.status !== "sent" && body.status !== "failed") return null;
  return body as unknown as MailSendResult;
}

export async function onSendResult(ctx: PluginContext, event: PluginEvent): Promise<void> {
  const result = asSendResult(event.payload);
  if (!result) return;
  try {
    await handleSendResult(ctx, result, event.companyId);
  } catch (error) {
    ctx.logger.error("Campaign send result failed", { key: result.key, error: message(error) });
  }
}

/** When the Mailbox asks for a cold send again (`retryAt`), as ISO; null when it does not say, or not readably. */
function retryTime(result: MailSendResult): string | null {
  const at = typeof result.retryAt === "string" ? Date.parse(result.retryAt) : Number.NaN;
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

export async function handleSendResult(ctx: PluginContext, result: MailSendResult, companyId?: string): Promise<"advanced" | "failed" | "retrying" | "deferred" | "ignored"> {
  if (result.status === "failed" && !result.permanent) {
    const retryAt = retryTime(result);
    if (retryAt) {
      const asked = await outboxStatus(ctx, result.key);
      if (asked && record(asked.payload).cold === true) {
        // Waiting is not a failed attempt. The enrollment first, then the request: a crash between leaves a request the next attempt replaces.
        const enrollmentId = enrollmentIdOf(result);
        const deferred = enrollmentId ? await deferColdStep(ctx, enrollmentId, result.key, retryAt) : false;
        await dropUnsentRequest(ctx, result.key);
        return deferred ? "deferred" : "ignored";
      }
    }
    await noteOutboxError(ctx, result.key, result.error ?? "Send failed; will retry");
    return "retrying";
  }
  const row = await settleOutbox(ctx, result.key, result as unknown as Record<string, unknown>, result.status === "sent" ? "done" : "failed");
  if (row) return applySendResult(ctx, row, result);
  // Sent after all, once the request was removed (it had been put off): a cold step still moves on, so it is not asked for again.
  if (result.status !== "sent" || !companyId || (await outboxStatus(ctx, result.key))) return "ignored";
  // The address went with the request: read again, because a reply is matched to the send by it.
  const enrollmentId = enrollmentIdOf(result);
  const enrollment = enrollmentId ? await enrollmentById(ctx, enrollmentId) : null;
  const email = enrollment && campaignAddress((await resolveRecipient(ctx, companyId, enrollment.contactId))?.emails);
  const payload = email ? { to: [{ email }] } : {};
  return applySendResult(ctx, { key: result.key, company_id: companyId, event: MAIL_EVENTS.sendRequested, payload, status: "done", attempts: 0, last_error: null, result: null }, result);
}

function enrollmentIdOf(result: MailSendResult): string | null {
  return (typeof result.context?.id === "string" && result.context.id) || /^campaigns:step:(.+):(\d+)$/.exec(result.key)?.[1] || null;
}

/** A cold step that was put off waits without a `sending_key`; a late `sent` for that same step still counts. */
async function isPutOffColdStep(ctx: PluginContext, enrollment: EnrollmentDraft, row: OutboxRow): Promise<boolean> {
  if (enrollment.sendingKey || enrollment.openIssueId || campaignMailKey(enrollment.id, enrollment.stepPosition) !== row.key) return false;
  if (record(row.payload).cold === true) return true;
  const campaign = await getCampaign(ctx, enrollment.campaignId);
  if (campaign && isColdCampaign(campaign)) return true;
  return mayBeColdStep(campaign, enrollment.contactId, await resolveRecipient(ctx, enrollment.companyId, enrollment.contactId));
}

async function applySendResult(ctx: PluginContext, row: OutboxRow, result: MailSendResult): Promise<"advanced" | "failed" | "ignored"> {
  const enrollmentId = enrollmentIdOf(result);
  const enrollment = enrollmentId ? await enrollmentById(ctx, enrollmentId) : null;
  if (!enrollment || enrollment.companyId !== row.company_id) return "ignored";
  if (enrollment.sendingKey !== result.key && !(result.status === "sent" && (await isPutOffColdStep(ctx, enrollment, row)))) return "ignored";
  const steps = await listSteps(ctx, enrollment.campaignId);

  if (result.status === "failed") {
    // A reply may have stopped the enrollment meanwhile: then nobody needs to send it.
    if (enrollment.status !== "running") {
      await saveEnrollment(ctx, { ...enrollment, sendingKey: null });
      return "ignored";
    }
    // The Mailbox refused because the address is on its do-not-email list: stop, never hand it to a person to send.
    const blocked = suppressedFromResult(result);
    if (blocked.length > 0) {
      const sentFrom = await getCampaign(ctx, enrollment.campaignId);
      for (const entry of blocked) {
        // The Mailbox refused this campaign's send: on this campaign's sender's list, or on every one for a hard bounce.
        await suppressAddress(ctx, { companyId: enrollment.companyId, email: entry.email, reason: campaignSuppressionReason(entry.reason), scope: entry.scope, source: PIB_PLUGINS.mailbox, contactId: enrollment.contactId, senderKey: sentFrom ? campaignSenderKey(sentFrom) : "" });
      }
      await saveEnrollment(ctx, { ...enrollment, sendingKey: null, status: "stopped", nextDueAt: null });
      return "failed";
    }
    await failStep(ctx, enrollment, steps, result.error ?? "The Mailbox could not send it", record(row.payload).cold === true);
    return "failed";
  }

  const sentStep = stepFor(steps, enrollment.stepPosition, enrollment.variant, enrollment.enrolledAt);
  const payload = record(row.payload);
  const to = Array.isArray(payload.to) ? record(payload.to[0]).email : null;
  // Where a reply arrives (the Mailbox says what the message carried; else what we asked for), and what the email was about: a send through the email
  // provider has no thread or Message-ID, so a reply is matched to it by these (`matchByReplyTo`).
  // A cold email carries no Reply-To, so only the Mailbox knows where its answer arrives: the lane mailbox it rotated to, never the Reply-To we asked for.
  const asked = payload.cold === true ? undefined : record(payload.replyTo).email;
  const replyTo = (typeof result.replyTo === "string" && result.replyTo ? result.replyTo : typeof asked === "string" ? asked : "").trim().toLowerCase();
  const subject = typeof payload.subject === "string" ? payload.subject.slice(0, 300) : "";
  await insertStepEventOnce(ctx, {
    companyId: enrollment.companyId,
    campaignId: enrollment.campaignId,
    enrollmentId: enrollment.id,
    stepPosition: enrollment.stepPosition,
    eventType: "sent",
    variant: sentStep?.variant ?? "a",
    sourceKey: `sent:${result.key}`,
    meta: {
      to: typeof to === "string" ? to : null,
      messageId: result.messageId ?? null,
      threadId: result.threadId ?? null,
      key: result.key,
      ...(result.provider ? { provider: result.provider } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(subject ? { subject } : {}),
    },
  });

  // Not awaited: send result returns immediately; Drive save continues in the background.
  void saveSendRecord(ctx, {
    companyId: enrollment.companyId,
    campaignId: enrollment.campaignId,
    enrollmentId: enrollment.id,
    stepPosition: enrollment.stepPosition,
    variant: sentStep?.variant ?? "a",
    subject,
    messageId: result.messageId ?? null,
    threadId: result.threadId ?? null,
    sentAt: new Date(),
  }).catch(() => undefined);

  const sentEnrollment: EnrollmentDraft = {
    ...enrollment,
    sendingKey: null,
    mailThreadId: result.threadId ?? enrollment.mailThreadId ?? null,
    mailLastMessageId: result.messageId ?? enrollment.mailLastMessageId ?? null,
  };
  // Only a running enrollment moves on; a stopped one stays stopped.
  await saveEnrollment(ctx, enrollment.status === "running" ? advanceEnrollment(sentEnrollment, steps, new Date()) : sentEnrollment);
  return "advanced";
}

/**
 * The step could not be sent: a person sends it (email) or looks into it (SMS and
 * WhatsApp, which nobody can send by hand); marking the issue done moves the
 * contact on, cancelling it stops the campaign for them. A cold email step gets no
 * issue: it stops with the reason (`stopColdStep`). `askedCold` is what the request
 * itself said, for when the contact's tags cannot be read any more.
 */
export async function failStep(ctx: PluginContext, enrollment: EnrollmentDraft, steps: CampaignStepDraft[], error: string, askedCold = false): Promise<"issue" | "stopped"> {
  const [campaign, contact] = await Promise.all([
    getCampaign(ctx, enrollment.campaignId),
    resolveRecipient(ctx, enrollment.companyId, enrollment.contactId).catch(() => null),
  ]);
  const raw = stepFor(steps, enrollment.stepPosition, enrollment.variant, enrollment.enrolledAt);
  if (askedCold || ((!raw || stepChannel(raw) === "email") && isColdStep(campaign, contact?.tags))) {
    await stopColdStep(ctx, enrollment, error);
    return "stopped";
  }
  const vars = raw ? await personalVars(ctx, enrollment.companyId, campaign, contact) : null;
  const filled = raw && vars ? personalStep(raw, vars) : null;
  const name = contact?.name ?? enrollment.contactId;
  const channel = raw ? stepChannel(raw) : "email";
  // The email a person will send by hand carries the footer and this contact's unsubscribe link, like an automatic one.
  const hand = raw && channel === "email" ? await handSentEmail(ctx, { companyId: enrollment.companyId, campaign, step: raw, contact }) : null;
  // A value missing for this contact: the issue never shows the literal token, it says what to add.
  const gaps = hand ? hand.gaps : raw && filled ? renderGaps([filled.subject, filled.body], raw, vars?.custom) : [];
  const step = filled && gaps.length > 0 ? { ...filled, subject: "", body: mergeGapNote(gaps) } : filled;
  const to = channel === "email"
    ? (contact?.emails?.[0] ? `\n\nSend to: ${name} <${contact.emails[0]}>` : "")
    : `\n\nContact: ${name}`;
  const what = channel === "email" ? "Email" : CHANNEL_LABELS[channel];
  const issueId = await openIssueOnce(ctx, {
    companyId: enrollment.companyId,
    originId: sendFailedOrigin(enrollment.id, enrollment.stepPosition),
    title: `${clientPrefix(campaign?.clientRef ? campaign.clientName : null)}${what} not sent: ${step?.subject || (channel === "email" ? "Campaign step" : `${what} step ${enrollment.stepPosition}`)}: ${name}`,
    description: (channel === "email"
      ? [
        `The Mailbox could not send this campaign email to \`${recipientRef(enrollment.contactId)}\`: ${error}`,
        "",
        "Fix the cause if you can (reconnect Gmail on the Mailbox page, check the client's sending domain with list-sending-domains, or correct the address on the contact in the CRM), then send it: draft it with `partnersinbiz.mailbox:create-draft` and send it with `send-draft`, or send it from Gmail. Send the text below as written, including the last lines that say who we are and how to unsubscribe: never cut them. Mark this issue **done** to move the contact to the next step, or **cancelled** to stop the campaign for them.",
        "",
        ...(gaps.length > 0
          ? [mergeGapNote(gaps)]
          : [`**Subject:** ${hand?.subject ?? step?.subject ?? ""}`, "", hand?.text ?? step?.body ?? ""]),
      ]
      : [
        `The ${what} message of this campaign step could not be sent to \`${recipientRef(enrollment.contactId)}\`: ${error}`,
        "",
        `${what} is sent by the plugin, not by hand, and it never repeats a send whose result is unknown: if the provider's log (Twilio console, Monitor, Logs, Messaging) shows it was sent, nothing more is needed. Otherwise fix the cause (the number on the contact in the CRM, or the sender in the Campaigns settings). Mark this issue **done** to move the contact to the next step, or **cancelled** to stop the campaign for them.`,
        "",
        step?.body ?? "",
      ]
    ).join("\n") + to,
    assignee: await campaignAssignee(ctx, enrollment.companyId, campaign),
    wakeReason: "A campaign message failed",
    projectId: await projectForCampaign(ctx, enrollment.companyId, campaign),
  });
  await saveEnrollment(ctx, { ...enrollment, sendingKey: null, openIssueId: issueId });
  return "issue";
}

/** Recovers steps a crash left between two writes. Never throws, and one step that fails does not hold up the others. */
async function sweepColdSteps(ctx: PluginContext): Promise<void> {
  try {
    const released = await releaseStrandedSteps(ctx);
    if (released) ctx.logger.warn("Campaign steps with no send request are due again", { released });
  } catch (error) {
    ctx.logger.error("Campaign step sweep failed", { error: message(error) });
  }
  const keys = await unappliedColdKeys(ctx).catch((error) => {
    ctx.logger.error("Campaign step sweep failed", { error: message(error) });
    return [];
  });
  for (const key of keys) {
    try {
      const row = await outboxStatus(ctx, key);
      if (row?.result) await applySendResult(ctx, row, row.result as unknown as MailSendResult);
    } catch (error) {
      ctx.logger.error("Campaign step sweep failed", { key, error: message(error) });
    }
  }
}

/** Job: recover what a crash left, re-emit unanswered requests, then hand exhausted ones to a person (a cold one stops). */
export async function redeliverMail(ctx: PluginContext): Promise<{ emitted: number; failed: number; handedOver: number }> {
  await sweepColdSteps(ctx);
  const counts = await redeliver(ctx);
  let handedOver = 0;
  for (const enrollment of await enrollmentsWithFailedSend(ctx)) {
    try {
      if (!(await configSaved(ctx, enrollment.companyId))) continue;
      if (!(await isModuleEnabled(ctx, enrollment.companyId, PLUGIN_ID))) continue;
      const outcome = await failStep(ctx, enrollment, await listSteps(ctx, enrollment.campaignId), enrollment.lastError ?? "No answer from the Mailbox", enrollment.cold);
      if (outcome === "issue") handedOver += 1;
    } catch (error) {
      ctx.logger.error("Campaign failed-send handover failed", { enrollmentId: enrollment.id, error: message(error) });
    }
  }
  return { ...counts, handedOver };
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

function asMailReceived(payload: unknown): MailReceived | null {
  const body = record(payload);
  const from = record(body.from);
  if (typeof body.messageId !== "string" || !body.messageId) return null;
  if (typeof from.email !== "string" || !from.email.includes("@")) return null;
  return {
    ...(body as unknown as MailReceived),
    key: typeof body.key === "string" && body.key ? body.key : `mail:${body.messageId}`,
    subject: typeof body.subject === "string" ? body.subject : "",
    snippet: typeof body.snippet === "string" ? body.snippet : "",
    threadId: typeof body.threadId === "string" ? body.threadId : "",
    from: { email: from.email, name: typeof from.name === "string" ? from.name : null },
    replyTo: body.replyTo && typeof body.replyTo === "object" ? (body.replyTo as MailReceived["replyTo"]) : null,
  };
}

/** How far back a reply is matched to a send by its Reply-To mailbox (a reply later than that is a new conversation). */
export const REPLY_TO_MATCH_DAYS = 90;
/** A send is not an answer to a reply that arrived before it (clock skew between the provider and the mailbox is allowed for). */
const REPLY_CLOCK_SKEW_MS = 5 * 60_000;

/** `Re: Hi Ada` and `Hi Ada` are the same subject: replies and forwards lose their prefixes, case and spacing. */
export function plainSubject(subject: string): string {
  return subject.replace(/^\s*((re|fw|fwd|aw|sv|vs)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * A reply to an email that went out through the email provider. The provider's message has no Gmail thread and no Message-ID the Mailbox knows, so
 * the Mailbox cannot link the reply to the send. What a reply does have is where it arrived (the Reply-To mailbox: it is addressed to it, and
 * it landed in it) and who wrote it (the person the email went to). Each `sent` event keeps the Reply-To the message carried, the address
 * and the subject, so the reply is matched to the send whose Reply-To mailbox it came to, from the person it went to, sent before it arrived:
 * the newest such send, and among several, the one whose subject the reply carries. The send's key goes on the reply event, so the match can
 * be checked. Null when nothing matches, and the older ways of matching take over.
 */
export async function matchByReplyTo(ctx: PluginContext, companyId: string, mail: MailReceived): Promise<{ enrollment: EnrollmentDraft; sent: SentEvent } | null> {
  const mailboxes = new Set([mail.accountAddress, ...(mail.to ?? []).map((address) => address.email)].map((address) => String(address ?? "").trim().toLowerCase()).filter((address) => address.includes("@")));
  const from = mail.from.email.trim().toLowerCase();
  if (mailboxes.size === 0 || !from) return null;
  const arrived = Date.parse(mail.receivedAt);
  const at = Number.isFinite(arrived) ? arrived : Date.now();
  const sends = await sendsToAddress(ctx, companyId, from, new Date(at - REPLY_TO_MATCH_DAYS * 86_400_000).toISOString());
  const fits = sends.filter((sent) => {
    const replyTo = typeof sent.meta.replyTo === "string" ? sent.meta.replyTo.trim().toLowerCase() : "";
    const sentAt = Date.parse(sent.occurredAt);
    return typeof sent.meta.key === "string" && mailboxes.has(replyTo) && (!Number.isFinite(sentAt) || sentAt <= at + REPLY_CLOCK_SKEW_MS);
  });
  if (fits.length === 0) return null;
  const subject = plainSubject(mail.subject);
  // Newest first: the first whose subject the reply carries, else the newest.
  const best = (subject ? fits.find((sent) => plainSubject(String(sent.meta.subject ?? "")) === subject) : undefined) ?? fits[0]!;
  const enrollment = await enrollmentById(ctx, best.enrollmentId);
  return enrollment && enrollment.companyId === companyId ? { enrollment, sent: best } : null;
}

/**
 * The enrollment a message replies to: the send context when the Mailbox
 * linked it (a Gmail send), else the Reply-To mailbox it arrived at plus the
 * send it answers (an email provider send), else the sender's CRM contact's
 * most recently emailed enrollment, else that contact's newest running one.
 */
export async function matchEnrollment(ctx: PluginContext, companyId: string, mail: MailReceived): Promise<{ enrollment: EnrollmentDraft; sent: SentEvent | null; via?: "send-context" | "reply-to" | "contact" } | null> {
  const context = mail.replyTo;
  if (context?.plugin === PLUGIN_ID && context.kind === "campaign_step" && context.id) {
    const enrollment = await enrollmentById(ctx, context.id);
    if (enrollment && enrollment.companyId === companyId) {
      const [sent] = await latestSends(ctx, companyId, [enrollment.id]);
      return { enrollment, sent: sent ?? null, via: "send-context" };
    }
  }
  const byReplyTo = await matchByReplyTo(ctx, companyId, mail);
  if (byReplyTo) return { ...byReplyTo, via: "reply-to" };
  const contacts = await recipientsByEmail(ctx, companyId, mail.from.email);
  if (contacts.length === 0) return null;
  const enrollments = await enrollmentsForContacts(ctx, companyId, contacts.map((contact) => contact.id));
  if (enrollments.length === 0) return null;
  const sends = await latestSends(ctx, companyId, enrollments.map((row) => row.id));
  if (sends[0]) {
    const enrollment = enrollments.find((row) => row.id === sends[0]!.enrollmentId)!;
    return { enrollment, sent: sends[0], via: "contact" };
  }
  const running = enrollments.find((row) => row.status === "running");
  return running ? { enrollment: running, sent: null, via: "contact" } : null;
}

export async function onMailReceived(ctx: PluginContext, event: PluginEvent): Promise<void> {
  const mail = asMailReceived(event.payload);
  if (!mail || !event.companyId) return;
  try {
    await receiveOnce(ctx, event.companyId, MAIL_EVENTS.received, mail.key, () => handleReply(ctx, event.companyId, mail));
  } catch (error) {
    ctx.logger.error("Campaign reply handling failed", { messageId: mail.messageId, error: message(error) });
  }
}

export interface CampaignReplyOutcome extends Record<string, unknown> {
  matched: boolean;
  enrollmentId?: string;
  campaignId?: string;
  kind?: ReplyKind | null;
  confidence?: number | null;
  acted?: boolean;
  event?: string | null;
  issueId?: string | null;
}

function pct(value: number | null): string {
  return `${Math.round((value ?? 0) * 100)}%`;
}

export async function handleReply(ctx: PluginContext, companyId: string, mail: MailReceived): Promise<CampaignReplyOutcome> {
  const matched = await matchEnrollment(ctx, companyId, mail);
  if (!matched) return { matched: false };
  const { enrollment, sent, via } = matched;
  const campaign = await getCampaign(ctx, enrollment.campaignId);
  if (!campaign || campaign.companyId !== companyId) return { matched: false };

  const config = await jevConfigFor(ctx, companyId);
  const decision = config
    ? await decide(ctx, companyId, {
      config,
      purpose: "campaigns.reply",
      subject: { kind: "email", id: mail.messageId },
      state: replyState(mail),
      questions: REPLY_QUESTIONS,
    })
    : null;
  const answer = decision?.answers.reply_kind;
  const kind = answer && answer.type === "choice" && isReplyKind(answer.choice) ? answer.choice : null;
  const confidence = answer && answer.type === "choice" ? answer.confidence : null;
  const confident = Boolean(kind && shouldAct(answer, "update"));
  const cold = isColdCampaign(campaign);
  const plan = campaignReplyPlan(kind, confident, cold);
  if (confident && decision?.ids.reply_kind) await markDecisionActed(ctx, decision.ids.reply_kind).catch(() => undefined);

  const stepPosition = sent?.stepPosition ?? enrollment.stepPosition;
  const variant = sent?.variant ?? enrollment.variant;
  if (plan.event) {
    const recorded = await insertStepEventOnce(ctx, {
      companyId,
      campaignId: campaign.id,
      enrollmentId: enrollment.id,
      stepPosition,
      eventType: plan.event,
      variant,
      sourceKey: `${plan.event}:${mail.messageId}`,
      meta: { messageId: mail.messageId, threadId: mail.threadId || null, kind, confidence, ...(plan.event === "reply" && mail.snippet ? { snippet: mail.snippet.replace(/\s+/g, " ").trim().slice(0, 500) } : {}), ...(via ? { matchedBy: via } : {}), ...(via === "reply-to" && typeof sent?.meta.key === "string" ? { sendKey: sent.meta.key } : {}) },
    });
    if (recorded && plan.event !== "reply") await afterNegativeEvent(ctx, companyId, campaign.id);
  }

  if (plan.suppress) {
    // A bounce comes from a mailer daemon: suppress the address we sent to, not the sender.
    const address = plan.suppress === "bounce"
      ? (typeof sent?.meta.to === "string" ? sent.meta.to : null) ?? campaignAddress((await resolveRecipient(ctx, companyId, enrollment.contactId).catch(() => null))?.emails)
      : mail.from.email;
    if (address) {
      const scope = plan.suppress === "bounce" ? "all" : "marketing";
      // Stops the contact's campaigns of this sender (every sender's for a bounce) and cancels open step issues (POPIA).
      const senderKey = campaignSenderKey(campaign);
      await suppressAddress(ctx, { companyId, email: address, reason: plan.suppress, scope, source: PLUGIN_ID, contactId: enrollment.contactId, campaignId: campaign.id, senderKey });
      // Unsubscribes are shared; the Mailbox decides for itself which bounces are hard.
      if (plan.suppress === "unsubscribe") {
        await announceSuppression(ctx, companyId, suppressionPayload({ email: address, reason: "unsubscribe", scope, clientKind: campaign.clientRef ? campaign.clientKind : null, clientRef: campaign.clientRef, senderKey }));
      }
    }
  }
  if (plan.stop === "contact") await stopEnrollmentsForSender(ctx, companyId, enrollment.contactId, plan.suppress === "bounce" ? "" : campaignSenderKey(campaign));
  if (plan.stop === "this" && enrollment.status === "running") await stopEnrollment(ctx, enrollment.id);
  if (plan.pushDays && enrollment.status === "running") {
    await pushEnrollmentDue(ctx, enrollment.id, pushDate(enrollment.nextDueAt, new Date(), plan.pushDays));
  }

  let issueId: string | null = null;
  if (plan.issue) {
    const contact = await resolveRecipient(ctx, companyId, enrollment.contactId).catch(() => null);
    const name = contact?.name ?? mail.from.name ?? mail.from.email;
    const subject = mail.subject.trim() || "(no subject)";
    const followUp = plan.issue === "follow-up";
    const reason = !config
      ? "Smart sorting is not set up, so the reply was not read."
      : !decision
        ? "Smart sorting could not be reached, so the reply was not read."
        : kind && !confident
          ? `Smart sorting thinks it is ${REPLY_KIND_LABELS[kind]} but is only ${pct(confidence)} sure.`
          : kind
            ? `Smart sorting read it as ${REPLY_KIND_LABELS[kind]}.`
            : "Smart sorting could not tell what kind of reply it is.";
    const draft = `\`partnersinbiz.mailbox:create-draft\` (replyToMessageId \`${mail.messageId}\`), then \`send-draft\` if your delegation allows sending`;
    const logged = `\`partnersinbiz.campaigns:log-reply\` (messageId \`${mail.messageId}\``;
    const lines = followUp
      ? [
        `${name} (\`${recipientRef(enrollment.contactId)}\`) replied to campaign "${campaign.name}" (step ${stepPosition}, variant ${variant.toUpperCase()}). Smart sorting read it as **${REPLY_KIND_LABELS[kind!]}** (${pct(confidence)} sure), so the campaign is stopped for this contact.`,
        "",
        `Answer them: read it with \`partnersinbiz.mailbox:get-message\` (messageId \`${mail.messageId}\`), draft the reply with ${draft}, and log it with ${logged}, outcome \`answered\`, mailDraftId). Log the next step on the contact in the CRM, then mark this issue done.`,
        "When you close it, Campaigns checks the reply was answered or a decision was logged; if it reopens, finish what it lists.",
      ]
      : [
        `${name} (\`${recipientRef(enrollment.contactId)}\`) replied to campaign "${campaign.name}". ${reason}`,
        ...(cold ? ["", "This is a cold campaign, so it is already stopped for this contact: no further step goes to them."] : []),
        "",
        `Read it with \`partnersinbiz.mailbox:get-message\` (messageId \`${mail.messageId}\`), then do one of these and mark this issue done:`,
        `- They ask to stop getting these emails: \`partnersinbiz.campaigns:suppress-address\` (email \`${mail.from.email}\`, reason \`unsubscribe\`${campaign.clientRef ? `, client \`${campaign.clientKind ?? "company"}:${campaign.clientRef}\`` : ""}). ${campaign.clientRef ? "Every campaign of this client stops for them" : "Every campaign of PiB's own stops for them"} and the CRM and Mailbox are told.`,
        ...(cold
          ? [
            `- They asked something or want a person: answer them with ${draft}, then ${logged}, outcome \`answered\`).`,
            `- Nothing to answer (not now, or an automatic reply): ${logged}, outcome \`no-reply-needed\`).`,
          ]
          : [
            `- Not interested now, or they want a person: \`partnersinbiz.campaigns:stop-enrollment\` (enrollmentId \`${enrollment.id}\`), and answer them with ${draft} when they asked something, then ${logged}, outcome \`answered\`).`,
            `- An automatic reply (out of office): leave it running and say so with ${logged}, outcome \`no-reply-needed\`).`,
          ]),
        "When you close it, Campaigns checks the reply was answered or a decision was logged; if it reopens, finish what it lists.",
      ];
    lines.push("", `**Subject:** ${subject}`, "", `> ${mail.snippet.replace(/\n+/g, " ").slice(0, 500)}`);
    if (mail.from.email) lines.push("", `From: ${mail.from.email}`);
    issueId = await openIssueOnce(ctx, {
      companyId,
      originId: replyOrigin(enrollment.id, mail.messageId),
      title: `${clientPrefix(campaign.clientRef ? campaign.clientName : null)}${followUp ? "Reply from" : "Check reply from"} ${name}: ${subject}`,
      description: lines.join("\n"),
      assignee: await campaignAssignee(ctx, companyId, campaign),
      wakeReason: "A campaign contact replied",
      projectId: await projectForCampaign(ctx, companyId, campaign),
    });
  }

  return { matched: true, enrollmentId: enrollment.id, campaignId: campaign.id, kind, confidence, acted: confident, event: plan.event, issueId };
}

// ---------------------------------------------------------------------------
// A/B suggestion
// ---------------------------------------------------------------------------

/** Per-variant reply rates from Mailbox sends, through the kit verdict. A person still declares. */
export async function abSuggestionFor(ctx: PluginContext, campaignId: string): Promise<AbSuggestion> {
  const rows = await abEvents(ctx, campaignId);
  const replied = new Set(rows.filter((row) => row.event_type === "reply").map((row) => `${row.enrollment_id}:${row.step_position}`));
  const sends: { a: boolean[]; b: boolean[] } = { a: [], b: [] };
  for (const row of rows) {
    if (row.event_type !== "sent") continue;
    const arm = row.variant === "b" ? "b" : "a";
    sends[arm].push(replied.has(`${row.enrollment_id}:${row.step_position}`));
  }
  return abSuggestion(sends);
}
