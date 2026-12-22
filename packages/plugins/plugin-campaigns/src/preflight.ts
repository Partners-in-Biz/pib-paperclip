/**
 * Checks before a campaign asks for approval and again before it launches.
 *
 * `evaluatePreflight` is pure: it takes the facts (steps, who sends, which
 * channels work, what the audience can receive) and returns findings. An
 * `error` stops the approval request and the launch; a `warning` is shown to the
 * approver. `gatherPreflight` collects the facts from the plugin (and, for
 * `links`, the web).
 *
 * What is checked:
 * - every step has what it needs (subject and text; a WhatsApp first message
 *   needs a template; SMS length, parts and characters that make it cost more);
 * - the sender: a client's campaign has its own sender (never PiB's Gmail), the
 *   Mailbox is on, and the sender's domain health (SPF, DKIM, DMARC) when the
 *   Mailbox has reported it;
 * - the unsubscribe: a client's email must carry a working unsubscribe link; the
 *   one-click header (RFC 8058) is advised. With issue delivery (an agent sends each
 *   email by hand) the step issue carries the footer; no link is a warning;
 * - links: not a test or private address, https, tokens filled; and a live check
 *   that each link answers (404 and unknown hosts are errors; a blocked or slow
 *   site is a warning, since many sites refuse robots);
 * - each channel is configured; who can actually receive each channel.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { CLAIM_TERMS, isModuleEnabled, PIB_PLUGINS, safeFetch, scoreCreative, coldLaneIsOpen, CREATIVE_PASS_SCORE, type ColdLaneState } from "@partnersinbiz/pib-plugin-kit";
import { CHANNEL_LABELS, isMessagingChannel, smsLength, SMS_MAX_CHARS, SMS_SEGMENT_WARN, hasOptOutInstruction, withOptOutLine, WHATSAPP_SESSION_MAX, WHATSAPP_TEMPLATE_MAX, type Channel, type MessagingChannel } from "./channels.js";
import { launchAudience, channelsUsed, type LaunchAudience } from "./audience.js";
import { campaignMergeValues, countContactsInCountry, listSenderIdentityRows } from "./db.js";
import { isColdCampaign } from "./client-exclusion.js";
import { readColdLane } from "./cold-lane.js";
import { launchPlan } from "./tranche-approval.js";
import { readCampaignPreferences, readEmailBasisGate, type EmailBasisGate } from "./preferences.js";
import { BUILT_IN_MERGE_KEYS, MERGE_TOKEN_SOURCE, stepChannel, type CampaignDraft, type CampaignStepDraft } from "./domain.js";
import { extractLinks, linkConfig, unsubscribeLinkProblem } from "./links.js";
import { mergeGaps, namesLine, normalizeTokens, type MergeValues } from "./merge.js";
import { messagingSetup, readinessOf } from "./messaging.js";
import { resolveEmailSender, resolveMessageSender, type EmailSender } from "./sender.js";

export type FindingLevel = "error" | "warning";

export interface PreflightFinding {
  level: FindingLevel;
  code: string;
  message: string;
  /** What to do about it, in the words of the tool or setting. */
  fix?: string;
}

export interface PreflightResult {
  ok: boolean;
  errors: PreflightFinding[];
  warnings: PreflightFinding[];
  /** "Name <address>, replies to ..." for the approver, or null when no email step. */
  sentAs: string | null;
  /** Per text channel: who sends and the send window. */
  channels: Array<{ channel: Channel; sentFrom: string | null; ready: boolean; note: string | null }>;
}

export interface SenderHealth {
  status: "ok" | "warn" | "bad" | "unknown";
  detail: string;
  checkedAt: string | null;
}

export interface LinkCheck {
  url: string;
  status: number | null;
  error: string | null;
}

export interface PreflightFacts {
  campaign: Pick<CampaignDraft, "name" | "delivery" | "clientKind" | "clientRef" | "clientName"> & Partial<Pick<CampaignDraft, "audienceMode" | "icpId" | "icpSnapshot" | "liAssessment">>;
  steps: CampaignStepDraft[];
  email: EmailSender | null;
  emailHealth: SenderHealth | null;
  mailboxOn: boolean;
  /** Why an unsubscribe link cannot be built, or null when it can. */
  linkProblem: string | null;
  oneClick: boolean;
  channels: Partial<Record<MessagingChannel, { ready: boolean; reason: string | null; sentFrom: string | null; senderError: string | null }>>;
  audience: (Pick<LaunchAudience, "contacts" | "reach"> & { rulesUnreadable?: boolean }) | null;
  liveLinks: LinkCheck[] | null;
  /**
   * The campaign's own merge fields: its values, and the people they are checked against (the eligible audience), or null
   * when the audience was not loaded (then only the declared keys, fallbacks and shared values are checked).
   */
  merge?: { values: MergeValues; contacts: Array<{ id: string; name: string; emails?: string[] | null }> | null };
  /** The brand profile's banned words and the client's approved wordings, for the creative rubric. Missing means none. */
  bannedWords?: string[];
  approvedFacts?: string[];
  /** W1-08: the company's `postalAddress` setting. Missing means this check was not gathered (a caller with no company facts). */
  postalAddress?: string | null;
  /** W1-08: the company's email gate. Null when it could not be read (a cold campaign then fails closed). Missing: not gathered. */
  emailGate?: EmailBasisGate | null;
  /** W1-08: how many of the eligible contacts are in the UK (country GB). Null: the read failed. Missing: not gathered. */
  gbContacts?: number | null;
  /** S5-14: the cold lane as the Mailbox last announced it, for a cold campaign. Null: missing or unreadable. Missing: not gathered. */
  coldLane?: ColdLaneState | null;
  /** This check decides a launch that is happening now, so a lane not proven open is an error. */
  launching?: boolean;
}

/** W1-08: the footer must name our address when the gate is on or the campaign is cold (icp). */
export const POSTAL_ADDRESS_MISSING = "The postal address is not set, and the footer of every email must carry it.";

/** Text that means a step was left unfinished. Whole words, upper case, so ordinary prose ("todo list") is not caught. */
export const PLACEHOLDER_MARKERS = ["NOT-ISSUED-YET", "TODO", "TBC"] as const;

const KNOWN_TOKENS = new Set<string>(BUILT_IN_MERGE_KEYS);

/**
 * What was never filled in, in the subject, body (text and html) and WhatsApp template variables of one step or
 * A/B version: an unknown merge field such as `{{code}}` or `{{code1}}`, or a leftover marker such as NOT-ISSUED-YET.
 * `declared` are the campaign's own fields (they have values). Empty when the text is ready.
 */
export function unfilledPlaceholders(step: { subject: string; body: string; htmlBody?: string | null; templateVars?: string[] }, declared: Iterable<string> = []): string[] {
  const text = `${step.subject} ${step.body} ${step.htmlBody ?? ""} ${(step.templateVars ?? []).join(" ")}`;
  const known = new Set([...KNOWN_TOKENS, ...declared]);
  const unfilled: string[] = [];
  for (const match of text.matchAll(new RegExp(MERGE_TOKEN_SOURCE, "gi"))) {
    const key = match[1]!.toLowerCase();
    if (!known.has(key) && !unfilled.includes(`{{${key}}}`)) unfilled.push(`{{${key}}}`);
  }
  for (const marker of PLACEHOLDER_MARKERS) {
    if (new RegExp(`(?<![A-Za-z0-9-])${marker}(?![A-Za-z0-9-])`).test(text)) unfilled.push(marker);
  }
  return unfilled;
}

function stepName(step: CampaignStepDraft): string {
  return `Step ${step.position}${step.variant === "b" ? "B" : ""}`;
}

/** What is wrong with a link written in a message, or null. */
export function linkProblem(url: string): { level: FindingLevel; message: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { level: "error", message: `${url} is not a valid address.` };
  }
  const host = parsed.hostname.toLowerCase();
  if (/\{\{|\}\}|%7b%7b/i.test(url)) return { level: "warning", message: `${url} still has a {{token}} in it.` };
  if (host === "localhost" || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0)/.test(host) || host === "[::1]" || /\.(local|localhost|test|invalid|internal)$/.test(host) || /(^|\.)example\.(com|org|net)$/.test(host) || /(^|[.-])(staging|stage|dev|test)[.-]/.test(host)) {
    return { level: "error", message: `${url} looks like a test or private address.` };
  }
  if (parsed.protocol === "http:") return { level: "warning", message: `${url} is not https.` };
  return null;
}

/** ok, broken (a person following it would get an error page or nothing) or unsure (a site that refuses robots, a slow one). */
export function classifyLink(check: LinkCheck): "ok" | "broken" | "unsure" {
  if (check.status != null) {
    if (check.status === 404 || check.status === 410) return "broken";
    return check.status < 400 ? "ok" : "unsure";
  }
  return /ENOTFOUND|getaddrinfo|resolve|not found|no such host|Unknown host/i.test(check.error ?? "") ? "broken" : "unsure";
}

/** Findings for one batch of steps. Pure. */
export function evaluatePreflight(facts: PreflightFacts): PreflightResult {
  const errors: PreflightFinding[] = [];
  const warnings: PreflightFinding[] = [];
  const add = (level: FindingLevel, code: string, message: string, fix?: string) => (level === "error" ? errors : warnings).push({ level, code, message, ...(fix ? { fix } : {}) });
  const { campaign, steps } = facts;
  const isClient = Boolean(campaign.clientRef);
  const declared = new Set(facts.merge?.values.keys() ?? []);
  const known = new Set([...KNOWN_TOKENS, ...declared]);
  const used = channelsUsed(steps);
  // A campaign that opens an issue per step has an agent send each email by hand: there is no automatic sender to check.
  const automatic = campaign.delivery !== "issue";

  // W1-08 (plan PAR-20807 rev 3, section 7): an email names us, our address and where we got the details. Checked only
  // when the facts were gathered; a cold campaign always needs the address, others only when the gate is warn or enforce.
  if (used.includes("email") && facts.postalAddress !== undefined) {
    const cold = isColdCampaign({ icpId: campaign.icpId ?? null });
    const gateOn = facts.emailGate === "warn" || facts.emailGate === "enforce";
    if ((cold || gateOn) && !(facts.postalAddress ?? "").trim()) add("error", "no-postal-address", POSTAL_ADDRESS_MISSING, "set the postal address on the Campaigns page settings");
  }
  if (facts.gbContacts !== undefined && isColdCampaign({ icpId: campaign.icpId ?? null }) && !(campaign.liAssessment ?? "").trim()) {
    if (facts.gbContacts === null) add("error", "li-assessment-unknown", "Could not check whether UK contacts are in the audience, so the legitimate-interest assessment cannot be waived.", "try again");
    else if (facts.gbContacts > 0) add("error", "no-li-assessment", `${facts.gbContacts} UK contact${facts.gbContacts === 1 ? " is" : "s are"} in the audience and the campaign has no legitimate-interest assessment (UK cold email to named staff is personal data).`, "write the legitimate-interest assessment on the campaign");
  }

  // S5-14: a cold email leaves from a lane mailbox, so it is the lane's domains that must be healthy, not the campaign sender's.
  const coldEmail = isColdCampaign({ icpId: campaign.icpId ?? null }) && used.includes("email");
  if (coldEmail && facts.coldLane !== undefined) {
    const lane = facts.coldLane;
    const open = coldLaneIsOpen(lane);
    const fixDomain = "Fix the lane domain's DNS records (SPF, DKIM, DMARC) and check it again in the Mailbox.";
    // The leads are approved before the lane exists, so it blocks only from the launch approval on.
    const level: FindingLevel = facts.launching || launchPlan({ icpSnapshot: campaign.icpSnapshot ?? null }) ? "error" : "warning";
    if (!open) add(facts.launching ? "error" : "warning", "cold-lane-closed", `The cold sending lane is closed (no_cold_lane): ${lane?.reason ?? "the Mailbox has not reported an open one in the last 24 hours"}. The launch is refused until it is open, and a launch approval asked for now enrolls nobody.`);
    else if (lane?.domains.length === 0) add(level, "cold-domain-unknown", "The Mailbox named no sending domain for the cold lane, so its health is not known.", fixDomain);
    for (const domain of lane?.domains ?? []) {
      const why = domain.reasons.length > 0 ? `: ${domain.reasons.slice(0, 3).join(" ")}` : ".";
      if (domain.status === "bad") add(level, "cold-domain-bad", `The cold lane's domain ${domain.domain} is not set up to send${why}`, fixDomain);
      else if (domain.status === "unknown" || domain.stale) add(level, "cold-domain-unknown", `The health of the cold lane's domain ${domain.domain} is not known, or was checked too long ago.`, fixDomain);
      else if (domain.status === "warn") add("warning", "cold-domain-warn", `The cold lane's domain ${domain.domain} has a problem${why}`);
    }
  }

  if (steps.length === 0) add("error", "no-steps", "The campaign has no steps.", "add-campaign-step");
  // Stage 4d: a client list is sent to like any audience; its members have the stop paths contacts have (unsubscribe,
  // bounce, STOP, reply matching), so the 4c refusal is gone. Rolling back is not a reinstall: see rollback/README.md.

  for (const step of steps) {
    const channel = stepChannel(step);
    const where = stepName(step);
    const text = step.body.trim();
    if (channel === "email") {
      if (!step.subject.trim()) add("error", "empty-subject", `${where} has no subject.`, "add-campaign-step or create-ab-variant with a subject");
      if (!text && !(step.htmlBody ?? "").trim()) add("error", "empty-body", `${where} has no text.`);
    } else {
      if (!text) add("error", "empty-body", `${where} (${CHANNEL_LABELS[channel]}) has no text.`);
    }
    if (channel === "email" && text) {
      const rubric = scoreCreative({ platform: "email", text, bannedWords: facts.bannedWords, approvedFacts: facts.approvedFacts, claimTerms: CLAIM_TERMS });
      for (const blocker of rubric.blockers) add("warning", `creative-${blocker.rule}`, `${where}: ${blocker.text}`);
      if (rubric.score < CREATIVE_PASS_SCORE) add("warning", "creative-score", `${where} scores ${rubric.score} of 100 on the creative rubric (it passes at ${CREATIVE_PASS_SCORE}). ${rubric.notes.filter((n) => !n.startsWith("Tone is not scored")).slice(0, 3).join(" ")}`.trim());
    }
    const unfilled = unfilledPlaceholders(step, declared);
    if (unfilled.length > 0) add("error", "unfilled-placeholder", `${where} still has a placeholder that was never filled in: ${unfilled.join(", ")}. Known merge fields: ${[...known].join(", ")}. A campaign's own field (like offer_code) is known once it has values (set-campaign-merge-values).`, "edit-campaign-step with the real text, or set-campaign-merge-values");
    for (const raw of extractLinks(normalizeTokens(`${step.body} ${step.htmlBody ?? ""}`))) {
      // A link whose tokens are all known merge fields is checked as it will be sent (the token stands in for a value).
      const tokens = [...raw.matchAll(new RegExp(MERGE_TOKEN_SOURCE, "gi"))].map((match) => match[1]!.toLowerCase());
      const url = tokens.length > 0 && tokens.every((key) => known.has(key)) ? raw.replace(new RegExp(MERGE_TOKEN_SOURCE, "gi"), "x") : raw;
      const problem = linkProblem(url);
      if (problem) add(problem.level, "link", `${where}: ${problem.message}`);
    }
    if (channel === "sms") {
      const length = smsLength(withOptOutLine(step.body));
      if (text.length + 24 > SMS_MAX_CHARS) add("error", "sms-too-long", `${where} is too long for one SMS (the limit is ${SMS_MAX_CHARS} characters).`);
      else if (length.segments > SMS_SEGMENT_WARN) add("warning", "sms-parts", `${where} is ${length.segments} SMS parts (${length.units} ${length.encoding === "gsm7" ? "characters" : "units"}); each part is billed. Shorten it.`);
      if (length.encoding === "ucs2") add("warning", "sms-ucs2", `${where} has ${length.nonGsm.slice(0, 5).join(" ")} which switches the whole message to 70 characters a part; plain characters keep it at 160.`);
    }
    if (channel === "whatsapp") {
      if (!step.templateRef) {
        add("warning", "whatsapp-template", `${where} has no WhatsApp template. A free-form message only reaches people who wrote to us in the last 24 hours; everyone else needs an approved template.`, "add-campaign-step with templateRef (from the Twilio Content Template Builder)");
      } else {
        if (!hasOptOutInstruction(step.body)) add("warning", "whatsapp-stop", `${where}: the approved template text must say how to opt out (reply STOP); make sure it does.`);
        if (text.length > WHATSAPP_TEMPLATE_MAX) add("error", "whatsapp-too-long", `${where} is over the ${WHATSAPP_TEMPLATE_MAX} character limit for a template.`);
      }
      if (!step.templateRef && text.length > WHATSAPP_SESSION_MAX) add("error", "whatsapp-too-long", `${where} is over the ${WHATSAPP_SESSION_MAX} character limit.`);
    }
  }

  // The campaign's own merge fields, per contact (plan PAR-15826 Q3, Q4, Q7, Q9).
  if (facts.merge && declared.size > 0) {
    const contacts = facts.merge.contacts;
    const gaps = mergeGaps(steps, contacts ?? [], facts.merge.values);
    const fix = "set-campaign-merge-values, or launch-campaign with contactIds of the contacts that have values";
    for (const gap of gaps.missing) add("error", "merge-missing", `{{${gap.field}}} has no value for ${gap.contacts.length} contact${gap.contacts.length === 1 ? "" : "s"} in the audience: ${namesLine(gap.contacts)}. Nobody is sent a blank or the token.`, fix);
    for (const gap of gaps.unsafeInLink) add("error", "merge-unsafe-in-link", `{{${gap.field}}} sits in a link, and the value of ${gap.contacts.length} contact${gap.contacts.length === 1 ? "" : "s"} has characters a link cannot carry (only letters, digits and . _ ~ -): ${namesLine(gap.contacts)}.`, "set-campaign-merge-values with a corrected value");
    for (const field of gaps.fallback) add("error", "merge-fallback", `{{${field}|...}} has a fallback. A campaign's own field takes a real value per contact or nothing goes out: write {{${field}}}.`, "edit-campaign-step");
    if (contacts) for (const gap of gaps.unmatched) add("warning", "merge-unmatched", `${gap.count} value${gap.count === 1 ? "" : "s"} of {{${gap.field}}} belong${gap.count === 1 ? "s" : ""} to an email that is nobody in the audience; they are kept and not used.`);
    for (const gap of gaps.duplicates) add("warning", "merge-duplicate-value", `{{${gap.field}}}: ${gap.emails} emails share a value with another email. An offer code can be redeemed once: check the values.`);
  }

  // Channels
  const channels: PreflightResult["channels"] = [];
  for (const channel of used) {
    if (channel === "email") {
      if (automatic && !facts.mailboxOn) add("error", "mailbox-off", "The campaign sends email but the Mailbox module is switched off.", "Turn the Mailbox on in Setup, and connect Gmail or add the sending domain the campaign goes out from.");
      continue;
    }
    if (campaign.delivery !== "auto") add("error", "needs-auto", `${CHANNEL_LABELS[channel]} steps are sent by the plugin itself, so the campaign's delivery must be auto.`, "update-campaign with delivery auto");
    const info = facts.channels[channel];
    if (!info || !info.ready) {
      add("error", "channel-not-ready", `${CHANNEL_LABELS[channel]} steps cannot go out: ${info?.reason ?? "no provider is set up"}`, "Finish the SMS and WhatsApp items on the Setup page (provider account, auth token secret, sender number).");
      channels.push({ channel, sentFrom: null, ready: false, note: info?.reason ?? null });
      continue;
    }
    if (info.senderError) add("error", "no-sender-number", info.senderError, "set-sender-identity");
    channels.push({ channel, sentFrom: info.sentFrom, ready: !info.senderError, note: info.senderError });
  }

  // Email sender, domain and unsubscribe
  let sentAs: string | null = null;
  if (automatic && used.includes("email")) {
    if (facts.email && !facts.email.ok) add("error", "no-sender", facts.email.error, "set-sender-identity");
    if (facts.email?.ok) {
      const from = facts.email.identity?.fromAddress;
      sentAs = `${facts.email.fromName ? `${facts.email.fromName} ` : ""}${from ? `<${from}>` : "(the Mailbox's default account)"}${facts.email.replyTo ? `, replies to ${facts.email.replyTo}` : ""}`.trim();
      if (!facts.email.replyTo && isClient) add("warning", "no-reply-to", "No reply-to is set, so replies go to the sending address. If that is a send-only address on the client's sending domain nobody reads it and replies are lost: set a reply-to somebody reads.");
      const health = facts.emailHealth;
      if (coldEmail) {
        // The lane's domains were checked above; the campaign sender's own domain sends none of it.
      } else if (!health || health.status === "unknown") {
        add("warning", "domain-unknown", `The sender's domain health (SPF, DKIM, DMARC) has not been reported by the Mailbox, so it is not known whether this email will reach inboxes${from ? ` from ${from.split("@")[1] ?? "this domain"}` : ""}.`);
      } else if (health.status === "bad") {
        add("error", "domain-bad", `The sender's domain is not set up to send: ${health.detail}`, "Fix the DNS records (SPF, DKIM, DMARC) for the sending domain, then check again.");
      } else if (health.status === "warn") {
        add("warning", "domain-warn", `The sender's domain has a problem: ${health.detail}`);
      }
    }
    if (facts.linkProblem) {
      add(isClient ? "error" : "warning", "no-unsubscribe-link", `Emails cannot carry an unsubscribe link yet: ${facts.linkProblem}`, "Set the public base URL in the Campaigns settings and open the Campaigns page once.");
    }
    if (!facts.oneClick) add("warning", "no-one-click", "The one-click unsubscribe header (RFC 8058) is not on: mail clients show their own Unsubscribe button only with it, and Gmail and Yahoo expect it from bulk senders. The footer link and reply STOP still work.", "Save the one-click unsubscribe address in the Campaigns settings (Setup shows the steps).");
  }

  // Issue delivery: an agent sends each email by hand from an issue that carries the footer; without a link it says reply STOP only.
  if (!automatic && used.includes("email") && facts.linkProblem) {
    add("warning", "no-unsubscribe-link", `The step issues will end with "reply STOP" only, without an unsubscribe link: ${facts.linkProblem}`, "Set the public base URL in the Campaigns settings and open the Campaigns page once.");
  }

  // Live links
  for (const check of facts.liveLinks ?? []) {
    const verdict = classifyLink(check);
    if (verdict === "broken") add("error", "broken-link", `${check.url} does not work (${check.status ?? check.error ?? "no answer"}).`);
    else if (verdict === "unsure") add("warning", "link-unsure", `${check.url} could not be confirmed (${check.status ?? check.error ?? "no answer"}). Open it yourself.`);
  }

  // Audience
  const audience = facts.audience;
  if (audience?.rulesUnreadable) {
    // S6: who is eligible is unknown, so nothing below can be counted.
    add("error", "rules-unreadable", "The email rules, the gate setting or the do-not-email list could not be read, so this cold campaign reaches nobody for now.", "Try again in a few minutes.");
  } else if (audience) {
    // An ICP campaign has no audience before its launch approval is asked for (S5-07); after that it is the promoted leads.
    const icp = isColdCampaign({ icpId: campaign.icpId ?? null });
    if (audience.contacts.length === 0 && !(icp && !launchPlan({ icpSnapshot: campaign.icpSnapshot ?? null }))) {
      add("error", "empty-audience", "The audience matches nobody: there is no one to send this campaign to.", icp
        ? "It goes to the approved leads added to the CRM, at their verified address, never to a tag or segment. Check them on the Leads tab, then ask for the launch approval again."
        : "Change the audience (the tag or segment) so it matches at least one contact.");
    }
    for (const channel of used) {
      const reach = audience.reach[channel];
      if (channel !== "email" && reach === 0) add("error", "nobody-reachable", `Nobody in the audience can receive ${CHANNEL_LABELS[channel]}: a contact needs a mobile number and a recorded opt-in for this sender.`, "record-channel-consent for people who agreed, with the evidence");
      else if (channel !== "email" && reach < audience.contacts.length) add("warning", "partly-reachable", `${reach} of ${audience.contacts.length} contacts can receive ${CHANNEL_LABELS[channel]} (a mobile number and a recorded opt-in for this sender); the rest skip those steps.`);
      else if (channel === "email" && audience.contacts.length > 0 && reach === 0) add("error", "nobody-reachable", "Nobody in the audience has an email address that is not on the do-not-email list.");
    }
  }

  return { ok: errors.length === 0, errors, warnings, sentAs, channels };
}

// ---------------------------------------------------------------------------
// The Mailbox's report on a sender's domain
// ---------------------------------------------------------------------------

/**
 * The Mailbox may announce how a connected account's domain is set up (SPF, DKIM,
 * DMARC) as the event `sender.health`: `{ accountAddress, domain?, default?,
 * status: ok | warn | bad, detail?, checkedAt }`. Campaigns keeps the last report
 * per account. Until the Mailbox sends one the preflight says the health is unknown.
 */
export const SENDER_HEALTH_EVENT = "sender.health";
/** What the Mailbox really announces: `mail.domain.health`, one event per sending domain (kit/Mailbox `DomainHealthEvent`). */
export const DOMAIN_HEALTH_EVENT = "mail.domain.health";
const healthState = (companyId: string, account: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "campaigns-senders", stateKey: `health:${account.toLowerCase()}` });
const domainHealthState = (companyId: string, domain: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "campaigns-senders", stateKey: `domain:${domain.toLowerCase()}` });

export async function rememberSenderHealth(ctx: PluginContext, companyId: string, payload: unknown): Promise<boolean> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const status = p.status === "ok" || p.status === "warn" || p.status === "bad" ? p.status : null;
  const account = typeof p.accountAddress === "string" && p.accountAddress.includes("@") ? p.accountAddress.trim().toLowerCase() : p.default === true ? "default" : null;
  if (!status || !account) return false;
  const health: SenderHealth = { status, detail: typeof p.detail === "string" ? p.detail.slice(0, 300) : "", checkedAt: typeof p.checkedAt === "string" ? p.checkedAt : new Date().toISOString() };
  await ctx.state.set(healthState(companyId, account), health);
  return true;
}

/**
 * `mail.domain.health`: `{ key, domain, status: healthy | warn | bad | unknown, healthy, sendReady, problems: [{ code, severity, message }], checkedAt, mailboxes }`.
 * Kept per domain, the newest `checkedAt` winning (events are at-most-once and re-sent hourly, so an older one can arrive late). It covers the
 * domain of a Gmail mailbox and of an email provider account alike: a provider domain's reputation problems (a bounce or complaint rate over the limit) are in it too.
 * A healthy domain that is not send-ready yet (the first month of DMARC) is a warning, and a domain the Mailbox could not judge is not stored (unknown stays unknown).
 * A bad domain blocks a launch only when `provider` says only the email provider sends from it (the Mailbox would refuse the send); a domain with a Gmail
 * mailbox on it stays a warning, exactly as before this event was read.
 */
export async function rememberDomainHealth(ctx: PluginContext, companyId: string, payload: unknown): Promise<boolean> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const domain = typeof p.domain === "string" ? p.domain.trim().toLowerCase() : "";
  const checkedAt = typeof p.checkedAt === "string" && Number.isFinite(Date.parse(p.checkedAt)) ? p.checkedAt : null;
  if (!domain.includes(".") || !checkedAt) return false;
  const problems = (Array.isArray(p.problems) ? p.problems : []).map((entry) => (entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {})).filter((entry) => typeof entry.message === "string");
  const worst = problems.some((entry) => entry.severity === "bad") ? "bad" : problems.some((entry) => entry.severity === "warn") ? "warn" : null;
  const judged = p.status === "bad" || worst === "bad" ? "bad" : p.status === "warn" || worst === "warn" ? "warn" : p.status === "healthy" ? (p.sendReady === false ? "warn" : "ok") : null;
  if (!judged) return false;
  // A domain only the email provider sends from: the Mailbox refuses marketing from it while it is bad, so the launch is refused too. A domain with a Gmail
  // mailbox on it: the Mailbox still sends from it (it blocks nothing there), so its problems are shown to the approver and block nothing, as before.
  const status = judged === "bad" && !(typeof p.provider === "string" && p.provider) ? "warn" : judged;
  const lines = problems.filter((entry) => entry.severity === "bad" || entry.severity === "warn").map((entry) => String(entry.message)).slice(0, 3);
  const detail = (lines.length > 0 ? lines.join(" ") : status === "warn" ? "The domain is healthy but not ready to send campaigns yet (its first month of DMARC monitoring)." : "").slice(0, 300);
  const before = (await ctx.state.get(domainHealthState(companyId, domain)).catch(() => null)) as SenderHealth | null;
  if (before && typeof before.checkedAt === "string" && Date.parse(before.checkedAt) > Date.parse(checkedAt)) return false;
  await ctx.state.set(domainHealthState(companyId, domain), { status, detail, checkedAt } satisfies SenderHealth);
  return true;
}

/** What the Mailbox last said about the account's sending domain: its own `sender.health` for the address when there is one, else `mail.domain.health` for the address's domain. */
export async function senderHealthFor(ctx: PluginContext, companyId: string, account: string | null | undefined): Promise<SenderHealth | null> {
  const read = async (key: ReturnType<typeof healthState>): Promise<SenderHealth | null> => {
    try {
      const stored = (await ctx.state.get(key)) as SenderHealth | null;
      return stored && typeof stored === "object" && stored.status ? stored : null;
    } catch {
      return null;
    }
  };
  const direct = await read(healthState(companyId, account ?? "default"));
  if (direct) return direct;
  const domain = account?.includes("@") ? account.split("@")[1]!.trim().toLowerCase() : null;
  return domain ? read(domainHealthState(companyId, domain)) : null;
}

// ---------------------------------------------------------------------------
// Gathering the facts
// ---------------------------------------------------------------------------

const MAX_LINKS = 12;
const LINK_TIMEOUT_MS = 8_000;

async function checkOne(ctx: PluginContext, url: string): Promise<LinkCheck> {
  const attempt = async (method: "HEAD" | "GET") => {
    const timer = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("timed out")), LINK_TIMEOUT_MS));
    return Promise.race([safeFetch(ctx, url, { method, maxRedirects: 4, maxChars: 4_000 }), timer]);
  };
  try {
    let res = await attempt("HEAD");
    // Many sites refuse HEAD; ask for the page itself before calling the link broken.
    if (res.status === 405 || res.status === 501 || res.status === 403) res = await attempt("GET");
    return { url, status: res.status, error: null };
  } catch (error) {
    return { url, status: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Asks each link whether it answers (up to 12 distinct links, four at a time). Never throws. */
export async function checkLinks(ctx: PluginContext, urls: string[]): Promise<LinkCheck[]> {
  // A link with a {{token}} is never fetched: it differs per contact (the approver sees one filled in).
  const list = [...new Set(urls)].filter((url) => !/\{\{|\}\}|%7b%7b/i.test(url) && !linkProblem(url)).slice(0, MAX_LINKS);
  const out: LinkCheck[] = [];
  for (let i = 0; i < list.length; i += 4) out.push(...(await Promise.all(list.slice(i, i + 4).map((url) => checkOne(ctx, url)))));
  return out;
}

export interface GatherOptions {
  /** Also ask the web whether each link works (the approval request does; a launch check does not). */
  network?: boolean;
  /** Also count who can receive each channel. */
  audience?: boolean;
  /** The launch itself is asking: a cold lane that is not proven open is an error. */
  launching?: boolean;
}

export async function gatherPreflight(ctx: PluginContext, companyId: string, campaign: CampaignDraft, steps: CampaignStepDraft[], options: GatherOptions = {}): Promise<PreflightResult> {
  const used = channelsUsed(steps);
  const identityRows = await listSenderIdentityRows(ctx, companyId);
  const setup = await messagingSetup(ctx, companyId);
  const channels: PreflightFacts["channels"] = {};
  for (const channel of used) {
    if (!isMessagingChannel(channel)) continue;
    const readiness = readinessOf(setup, channel);
    const sender = readiness.ready ? await resolveMessageSender(ctx, companyId, campaign, channel, setup, identityRows) : null;
    channels[channel] = { ready: readiness.ready, reason: readiness.reason, sentFrom: sender?.ok ? sender.from : null, senderError: sender && !sender.ok ? sender.error : null };
  }
  const automatic = campaign.delivery !== "issue";
  const email = automatic && used.includes("email") ? await resolveEmailSender(ctx, companyId, campaign, identityRows) : null;
  const audience = options.audience === false ? null : await launchAudience(ctx, companyId, campaign, steps, [], setup.config.defaultCountry).catch(() => null);
  const cold = isColdCampaign(campaign);
  const emailGate: EmailBasisGate | null = used.includes("email") ? await readEmailBasisGate(ctx, companyId, { strict: cold }).catch(() => null) : null;
  const postalAddress = used.includes("email") ? await readCampaignPreferences(ctx, companyId).then((values) => (typeof values.postalAddress === "string" ? values.postalAddress : null)).catch(() => null) : undefined;
  const gbContacts = cold && audience ? await countContactsInCountry(ctx, companyId, audience.eligible.map((contact) => contact.id), "GB") : undefined;
  const facts: PreflightFacts = {
    campaign,
    steps,
    email,
    emailHealth: email?.ok ? await senderHealthFor(ctx, companyId, email.identity?.fromAddress ?? null) : null,
    mailboxOn: await isModuleEnabled(ctx, companyId, PIB_PLUGINS.mailbox),
    linkProblem: used.includes("email") ? await unsubscribeLinkProblem(ctx, companyId) : null,
    oneClick: Boolean((await linkConfig(ctx, companyId)).oneClick),
    channels,
    audience,
    merge: { values: await campaignMergeValues(ctx, companyId, campaign.id), contacts: audience ? audience.eligible : null },
    postalAddress,
    emailGate,
    gbContacts,
    coldLane: cold ? await readColdLane(ctx, companyId) : undefined,
    launching: options.launching,
    liveLinks: options.network ? await checkLinks(ctx, steps.flatMap((step) => extractLinks(`${step.body} ${step.htmlBody ?? ""}`))) : null,
  };
  const result = evaluatePreflight(facts);
  return result;
}

/** The result as lines for the approval issue and the tool answer. */
export function preflightLines(result: PreflightResult): string[] {
  const lines: string[] = [];
  for (const finding of result.errors) lines.push(`- **Fix before approval:** ${finding.message}${finding.fix ? ` (${finding.fix})` : ""}`);
  for (const finding of result.warnings) lines.push(`- Check: ${finding.message}`);
  return lines;
}
