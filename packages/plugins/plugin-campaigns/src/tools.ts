import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { growthToolDeclarations, type GrowthDeclarationOptions } from "@partnersinbiz/pib-plugin-kit";

function schema(required: string[], properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", required, properties, additionalProperties: false };
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string, minimum = 0): JsonSchema => ({ type: "integer", minimum, description });

const campaignId = str("Campaign id, from create-campaign or list-campaigns.");
const reason = str("Optional. Why, in one sentence. Kept on the campaign's record of changes.");
const enrollmentId = str("Enrollment id: one contact in one campaign (from launch-campaign, enroll-contact, or the step or reply issue).");
const variant = { type: "string", enum: ["a", "b"], description: "Step version: a (the original) or b (the A/B test version)." } satisfies JsonSchema;

/** Who the campaign is for. Omit all three for PiB's own work. */
const clientParams: Record<string, JsonSchema> = {
  client: str("The client this is for: company:<CRM company id> or contact:<CRM contact id> (a sole trader). Omit for PiB's own work; \"own\" moves a draft back to own work."),
  clientKind: { type: "string", enum: ["company", "contact"], description: "Kind of clientRef (default company). Alternative to client." },
  clientRef: str("CRM company or contact id. Alternative to client. Omit for PiB's own work."),
};

const audienceMode = {
  type: "string",
  enum: ["tags", "client_contacts", "client_contact", "client_list"],
  description:
    "Who launch enrolls. tags: CRM contacts with any of audienceTags; no tags means ALL contacts, allowed only when the approval says 'All contacts (N)'. client_contacts: the contacts at the client company, narrowed by audienceTags (default for a company client). client_contact: the client contact alone (default for a contact client). client_list: the people on the client's own list, never our contacts; each member has the stop paths a contact has.",
} satisfies JsonSchema;

/** A campaign's mode: what an agent may do on it without a person. `full` is Auto, not selectable until it ships. */
const autopilotMode = {
  type: "string",
  enum: ["off", "safe", "full"],
  description: "off: agents only stop sends. safe (default): agents draft, read and stop; launching, resuming, enrolling into a running campaign and picking a winner are a person's click. full (Auto) is not available yet.",
} satisfies JsonSchema;

const audienceTags = { type: "array", items: { type: "string" }, description: "CRM tags; a contact with any of them is in the audience. Case does not matter." } satisfies JsonSchema;

const delivery = {
  type: "string",
  enum: ["issue", "email", "auto"],
  description:
    "issue (default): each due step opens an issue for the campaign's agent, who sends the email. email: the Mailbox sends each due email step as marketing mail, with the merge tokens filled in. auto: every step goes out by itself on its own channel (email through the Mailbox, SMS and WhatsApp through the messaging provider); needed for any SMS or WhatsApp step.",
} satisfies JsonSchema;

const channelParam = {
  type: "string",
  enum: ["email", "sms", "whatsapp"],
  description: "How the step goes out: email (default), sms or whatsapp. SMS and WhatsApp need the campaign's delivery set to auto, a configured provider, a sender number and a recorded opt-in for each person.",
} satisfies JsonSchema;

const campaignFields: Record<string, JsonSchema> = {
  name: str("Short internal name, e.g. 'Spring website offer'."),
  description: str("Internal notes: the goal and who it is for. Not sent."),
  fromName: str("Sender name to show, e.g. 'Sam at Acme Studio'. Overrides the name on the sender identity (set-sender-identity). A client's campaign must have its own sender identity."),
  fromLocal: str("Kept for compatibility; it does not choose the sending mailbox. The mailbox comes from the sender identity (set-sender-identity) or, for PiB's own campaigns, the Mailbox's default account."),
  replyTo: str("Address replies should go to. Overrides the reply-to on the sender identity."),
  audienceTags,
  audienceMode,
  delivery,
  ...clientParams,
  startAt: str("ISO date or time. The first step is not due before it; empty starts on approval."),
  endAt: str("ISO date or time the campaign is meant to end. For reporting only."),
  experimentId: str("Growth Lab experiment this campaign tests (from propose-experiment, same client). The daily measure-experiments job judges its A/B steps. Omit when it tests nothing."),
};

const stepBody = str("Plain-text body. Merge tokens: {{first_name}}, {{last_name}}, {{name}}, {{company}}, {{email}}, {{unsubscribe_url}}; add a fallback as {{first_name|there}}. A campaign's own field, such as {{offer_code}}, takes one value per contact loaded with set-campaign-merge-values (no fallback); a contact without a value is never sent it. Say who we are and why they get it. A footer with the sender and how to opt out (an unsubscribe link and reply STOP) is added to every email by the plugin (with delivery issue it is already at the end of the step issue: send it whole); an SMS gets 'Reply STOP to opt out.' unless the text already tells the reader to reply STOP.");
const stepSubject = str("Email subject. The same merge tokens work here. Not used for SMS and WhatsApp steps.");

/** Growth Lab tools come from the kit; Campaigns runs own and client scopes only (015 limits client_kind to company and contact). */
export const GROWTH_TOOL_OPTIONS: GrowthDeclarationOptions = {
  kinds: ["own", "client"],
  descriptions: {
    "performance-review": "Growth Lab review of one scope: running and proposed experiments, pending playbook changes and hypothesis types ranked by UCB. Omit scope for PiB's own work. Never mix scopes.",
    "get-playbook": "The scope's playbook (markdown rules to follow when planning), its version, recent versions and pending changes. Created on first use. Omit scope for PiB's own work. Never mix scopes. Also returns the scope's shared `monthlyFocus` (and `monthlyFocusPrompt`) from Social: write campaigns around it; if its state is none or expired, ask the owner or flag it, do not invent a focus.",
    "list-experiments": "Growth Lab experiments of one scope with arms, verdicts and the scoreboard. Omit scope for PiB's own work. Never mix scopes.",
  },
};

export const CAMPAIGN_TOOLS: PluginToolDeclaration[] = [
  {
    name: "create-campaign",
    displayName: "Create campaign",
    description:
      "Create a draft email program. Pass client for a client's campaign (it must exist in the CRM); omit it for PiB's own work. Returns the campaign id; next add steps, then request-campaign-approval.",
    parametersSchema: schema(["name"], { ...campaignFields, autopilotMode: { ...autopilotMode, description: "The mode it starts in: safe (default) or off. In Off an agent may not create, edit, enroll into a draft, ask for approval or read results; a person creates it in Off. An agent cannot create a campaign in full (Auto)." }, icpId: str("The Prospecting ICP this campaign targets (from create-icp or list-icps). It makes the campaign cold: a draft in Safe with email steps only. Its lead pool policy (minimum fit, tranche size, daily cap, countries) is set by a person on the campaign screen, never by an agent.") }),
  },
  {
    name: "update-campaign",
    displayName: "Update campaign",
    description:
      "Edit a draft. Omitted fields stay. Changing the audience, sender, delivery or dates after approval was asked for cancels that approval (approvalReset true): ask again.",
    parametersSchema: schema(["campaignId"], { campaignId, ...campaignFields }),
  },
  {
    name: "list-campaigns",
    displayName: "List campaigns",
    description: "List campaigns with status, audience, approval and launch state, and enrollment counts. Pass client for one client's campaigns; omit it for PiB's own.",
    parametersSchema: schema([], { ...clientParams }),
  },
  {
    name: "add-campaign-step",
    displayName: "Add campaign step",
    description: "Add a step to a draft campaign: an email (default), an SMS or a WhatsApp message. Steps run in the order added. Cancels a pending approval (ask again).",
    parametersSchema: schema(["campaignId"], {
      campaignId,
      channel: channelParam,
      subject: stepSubject,
      body: stepBody,
      delayDays: int("Days to wait after the previous step (after launch for step 1). Default 0."),
      templateRef: str("WhatsApp only: the approved Twilio Content template (HX followed by 32 letters and digits) a first message must use. Without it a WhatsApp message only reaches people who wrote to us in the last 24 hours."),
      templateVars: { type: "array", items: { type: "string" }, description: "WhatsApp template only: the merge tokens that fill the template's numbered variables in order, e.g. [\"{{first_name}}\", \"{{company}}\"]." },
    }),
  },
  {
    name: "launch-campaign",
    displayName: "Launch campaign",
    description:
      "Only for a paused campaign (enrolls audience contacts not in it yet, then runs) or a draft whose approval a person already marked done. An approved campaign normally launches by itself. Suppressed addresses are left out. In every mode a launch is a person's click: an agent is refused and says so on the campaign's task.",
    parametersSchema: schema(["campaignId"], {
      campaignId,
      contactIds: { type: "array", items: { type: "string" }, description: "CRM contact ids to enroll instead of the audience. Omit to use the audience." },
    }),
  },
  {
    name: "pause-campaign",
    displayName: "Pause campaign",
    description: "Pause an active campaign. Nothing is sent and no step issues open until resume-campaign.",
    parametersSchema: schema(["campaignId"], { campaignId, reason }),
  },
  {
    name: "set-campaign-mode",
    displayName: "Set campaign mode",
    description:
      "Set what agents may do on a campaign without a person: off, safe or full (Auto). An agent may lower the mode (full to safe, safe to off), never raise it: a person raises it on the campaign screen. The change applies from now on: what was sent or enrolled stays.",
    parametersSchema: schema(["campaignId", "mode"], { campaignId, mode: autopilotMode, reason }),
  },
  {
    name: "resume-campaign",
    displayName: "Resume campaign",
    description:
      "Resume a paused campaign so due steps go out again. A campaign a person or the automatic pause stopped is resumed by a person, in every mode; one this agent paused itself, by the agent only in Auto (full). When refused, say so on the campaign's task.",
    parametersSchema: schema(["campaignId"], { campaignId, reason }),
  },
  {
    name: "complete-campaign",
    displayName: "Complete campaign",
    description: "End an active or paused campaign. Nothing more is sent. In Off and Safe a person completes it; in Auto (full) an agent may once every enrollment is finished.",
    parametersSchema: schema(["campaignId"], { campaignId, reason }),
  },
  {
    name: "campaign-stats",
    displayName: "Campaign stats",
    description: "Enrolled, running and finished contact counts for a campaign.",
    parametersSchema: schema(["campaignId"], { campaignId }),
  },
  {
    name: "enroll-contact",
    displayName: "Enroll contact in campaign",
    description:
      "Add one CRM contact to a draft or active campaign. Only someone who fits the approved audience and agreed to hear from us. Refused for an unsubscribed or bounced address, or a second running enrollment. Into a draft an agent may in Safe and Auto, not in Off; into a launched campaign a person enrolls, in every mode: say so on the campaign's task.",
    parametersSchema: schema(["campaignId", "contactId"], {
      campaignId,
      contactId: str("CRM contact id (the id part of contact:<id>)."),
    }),
  },
  {
    name: "stop-enrollment",
    displayName: "Stop a contact's campaign",
    description: "Stop sending this campaign to one contact (not interested, wants a person, or asked). everyCampaign stops all their campaigns. Use suppress-address instead when they asked to stop getting email.",
    parametersSchema: schema(["enrollmentId"], {
      enrollmentId,
      everyCampaign: { type: "boolean", description: "True: stop every running campaign for this contact. Default false." },
    }),
  },
  {
    name: "suppress-address",
    displayName: "Add to do-not-email list",
    description:
      "Record an opt-out: the address never gets campaigns or sequences from that sender again, that sender's running campaigns stop, open step issues are cancelled, and the CRM and Mailbox are told (contact.suppressed). Use it for any 'stop', 'remove me' or complaint. Pass client for the sender they unsubscribed from (a client's list); without client it applies to every sender.",
    parametersSchema: schema(["email"], {
      email: str("The email address that asked to stop."),
      reason: { type: "string", enum: ["unsubscribe", "complaint", "manual"], description: "unsubscribe (default): they asked to stop. complaint: they complained or marked it spam. manual: a person decided." },
      client: str("Whose list: company:<CRM company id> or contact:<CRM contact id> for a client's campaigns, own for PiB's own. Omit for every sender (the safe default when they asked to stop everything)."),
    }),
  },
  {
    name: "suppress-domain",
    displayName: "Add a domain to the do-not-contact list",
    description:
      "Block a whole domain (ahslaw.co.za): nobody at that address or subdomain, and nobody linked to a CRM company with that domain, is ever in a campaign audience, before a lead exists. You can add a domain but not take one off: only the company owner does that on the Campaigns page. Without client the block is for every sender; with client, only that client's list (an icp campaign honours a row under any sender).",
    parametersSchema: schema(["domain"], {
      domain: str("The domain, e.g. ahslaw.co.za (a web address or an address @ahslaw.co.za works too). Never a free mail domain."),
      reason: str("Optional. Why, in one sentence (e.g. a client we never cold-contact)."),
      client: str("Whose list: company:<CRM company id> or contact:<CRM contact id>, own for PiB's own. Omit for every sender (the safe default)."),
    }),
  },
  {
    name: "list-suppressed-domains",
    displayName: "List blocked domains",
    description: "The domains on the do-not-contact list, with the sender each row is for (every sender, or one list), why, and who added it.",
    parametersSchema: schema([], {}),
  },
  {
    name: "suppress-phone",
    displayName: "Add to do-not-message list",
    description:
      "Record that someone asked not to get SMS or WhatsApp: the number is never messaged by that sender again, the sender's running campaigns stop for them, and open step issues are cancelled. A 'STOP' text is handled by the plugin itself; use this for an opt-out said in another way (a call, an email, a reply in their own words).",
    parametersSchema: schema(["phone"], {
      phone: str("The phone number, e.g. +27821234567 or 082 123 4567."),
      channel: { type: "string", enum: ["sms", "whatsapp", "both"], description: "Which channel they opted out of. Default both." },
      client: str("Whose list: company:<CRM company id> or contact:<CRM contact id>, or own. Omit for every sender."),
    }),
  },
  {
    name: "record-channel-consent",
    displayName: "Record SMS or WhatsApp opt-in",
    description:
      "Record that people agreed to be texted (or messaged on WhatsApp) by a sender: SMS and WhatsApp campaigns reach only people with a recorded opt-in for that sender and channel. Say exactly what they agreed to, where and when in evidence; never record an opt-in you did not see. granted false records an opt-out instead.",
    parametersSchema: schema(["channel", "evidence"], {
      channel: { type: "string", enum: ["sms", "whatsapp"], description: "The channel they agreed to." },
      contactIds: { type: "array", items: { type: "string" }, description: "CRM contact ids; each contact's mobile number is used. Up to 200 people per call together with phones." },
      phones: { type: "array", items: { type: "string" }, description: "Phone numbers, when they are not CRM contacts." },
      client: str("Whose list the opt-in is for: company:<CRM company id> or contact:<CRM contact id>, or own (default) for PiB's own marketing."),
      basis: { type: "string", enum: ["consent", "contract"], description: "consent (default): they agreed. contract: an existing customer being told about similar products with an opt-out in every message (SMS only; WhatsApp always needs consent)." },
      source: { type: "string", enum: ["form", "import", "manual", "reply", "api"], description: "Where it came from. Default manual." },
      evidence: str("What they agreed to, where and when, in a sentence (for example: Ticked 'SMS offers' on the Acme sign-up form on 2026-09-14). Kept with the record for POPIA."),
      granted: { type: "boolean", description: "false records that they opted out. Default true." },
    }),
  },
  {
    name: "set-sender-identity",
    displayName: "Set who a sender goes out as",
    description:
      "Set the identity a sender's messages go out as: the sending account (a Gmail mailbox connected in the Mailbox, or a send-only address on a client's own sending domain at the email provider), the display name, the reply-to, and the SMS and WhatsApp numbers. A client's campaign cannot be approved or sent without its own identity: it never goes out from PiB's own Gmail or number. Omitted fields stay; an empty string clears one.",
    parametersSchema: schema([], {
      client: str("Whose identity: company:<CRM company id> or contact:<CRM contact id>, or own (default) for PiB's own marketing."),
      fromAddress: str("The sending account: an email address the Mailbox sends from, either a connected Gmail mailbox or a send-only address on a verified sending domain of the email provider (list-mailboxes and list-sending-domains show them). The Mailbox refuses an address that is neither. A send-only address has no inbox, so also set replyTo to a mailbox somebody reads."),
      fromName: str("The name recipients see, e.g. 'Acme Plumbing'."),
      replyTo: str("Where replies go when it is not the sending mailbox."),
      smsFrom: str("The number SMS goes out from (+27...) or a Twilio Messaging Service SID (MG...)."),
      whatsappFrom: str("The WhatsApp sender number (+27...) registered with the provider."),
    }),
  },
  {
    name: "remove-sender-identity",
    displayName: "Remove a sender identity",
    description: "Remove the identity of a sender. A client's campaigns can then no longer be approved or sent until a new one is set.",
    parametersSchema: schema([], { client: str("Whose identity: company:<CRM company id> or contact:<CRM contact id>, or own (default).") }),
  },
  {
    name: "list-sender-identities",
    displayName: "List sender identities",
    description: "The identities set so far: who each sender goes out as (mailbox, name, reply-to, SMS and WhatsApp numbers).",
    parametersSchema: schema([], {}),
  },
  {
    name: "preflight-campaign",
    displayName: "Check a campaign before approval",
    description:
      "Run the checks an approval request runs, and read what to fix: every step has what it needs, a client campaign has its own sender, the channel is configured, the unsubscribe works, the sender's domain is healthy, every link works, and who can receive each channel. Errors stop the approval request; warnings go to the approver.",
    parametersSchema: schema(["campaignId"], {
      campaignId,
      links: { type: "boolean", description: "Check that each link answers (up to 12). Default true; false skips the web check." },
    }),
  },
  {
    name: "export-person-data",
    displayName: "Export what Campaigns holds about a person",
    description:
      "For a data subject access request: every client list the person is on (with its source and lawful basis) and their SMS, WhatsApp and email opt-ins, found by email or phone. Their campaign sends are in campaign-stats. Check the requester is the person before you share it.",
    parametersSchema: schema([], {
      email: str("The person's email address."),
      phone: str("The person's mobile number, like 082 123 4567 or +27821234567."),
    }),
  },
  {
    name: "log-reply",
    displayName: "Log what was done about a reply",
    description:
      "Record what you did about a campaign reply: answered (you drafted or sent an answer in the Mailbox) or no-reply-needed (an automatic reply, or nothing to answer). The reply issue's check counts it when you close the issue.",
    parametersSchema: schema(["messageId", "outcome", "note"], {
      messageId: str("The reply's Mailbox message id (in the reply issue)."),
      outcome: { type: "string", enum: ["answered", "no-reply-needed"], description: "answered: you drafted or sent an answer. no-reply-needed: an automatic reply or nothing to answer." },
      note: str("One or two plain sentences: what you answered or decided (max 1,000 characters)."),
      mailDraftId: str("The Mailbox draft id when you drafted an answer."),
    }),
  },
  {
    name: "create-feed-digest",
    displayName: "Create feed digest",
    description:
      "Draft one email campaign from an allow-listed RSS feed (up to 10 items not yet in a launched digest) and open the normal launch approval. A second call while that digest is still a draft creates nothing and returns it. Nothing is sent until a person approves.",
    parametersSchema: schema(["feedUrl", "audienceTags", "name", "subject"], {
      feedUrl: str("The feed address. It must be in the Campaigns settings list of digest feeds (digestFeedUrls)."),
      audienceTags: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 5, description: "1 to 5 CRM tags: who gets it. Required: a digest never goes to all contacts." },
      name: str("Short internal name, e.g. 'Toolchanges weekly digest'."),
      subject: str("The email subject."),
      category: str("Optional: only items with exactly this feed category. Digests of other categories track their own items."),
    }),
  },
  {
    name: "request-campaign-approval",
    displayName: "Request campaign approval",
    description:
      "Open the launch approval: the audience with its count ('All contacts (N)' when there are no tags), delivery, start and every step. It goes to the Reviewer first when there is one, else the approver. Once a person marks it done the campaign launches by itself. A campaign built from an ICP needs two approvals and this tool asks for both, in order. First the leads: it shows the ICP criteria and the accepted tranche (accept leads on the Leads tab first); approving enrolls nobody. A person then adds the leads to the CRM (Leads tab). Call this again for the launch: it says how many leads will be enrolled and emailed, and only that approval enrolls, exactly those leads. It is refused while leads are still pending in the CRM; changed criteria, leads or copy need a new one.",
    parametersSchema: schema(["campaignId"], { campaignId }),
  },
  {
    name: "review-campaign-approval",
    displayName: "Review campaign approval",
    description:
      "The Reviewer's verdict on a launch approval assigned to it (the Reviewer agent only). pass: your note goes on the issue and it moves to the approver, a person, who approves or sends back. changes: the approval is cancelled and the campaign's agent gets a task to revise it with your note.",
    parametersSchema: schema(["campaignId", "verdict", "note"], {
      campaignId,
      verdict: { type: "string", enum: ["pass", "changes"], description: "pass: ready for a person to decide. changes: send it back to be fixed." },
      note: str("What you checked (pass) or what to change (changes). Goes on the approval issue."),
    }),
  },
  {
    name: "create-ab-variant",
    displayName: "Create A/B variant",
    description:
      "Add a B version of a step (same channel as its A version, one per step); contacts are split evenly between A and B. On a draft it cancels a pending approval (ask again). On an active or paused campaign it reaches only people enrolled from then on (undo-ab-variant removes it); not while a winner is declared. An agent's B version on a running campaign is a proposal: in Safe a person approves it; in Auto on an own campaign that reaches no current client, the mechanical check and then the Reviewer's pass put it live; refused in Off and on client work in Auto. One open change per campaign.",
    parametersSchema: schema(["campaignId", "position"], {
      campaignId,
      position: int("Step number to add a B version to (1 is the first step).", 1),
      subject: stepSubject,
      body: stepBody,
      reason,
    }),
  },
  {
    name: "review-campaign-change",
    displayName: "Review campaign change",
    description:
      "The Reviewer's verdict on an agent's new B version of a running campaign in Auto, assigned to it (the Reviewer agent only). pass: it goes live for people enrolled from then on, if the campaign is still Auto, reaches no current client and the mechanical check is clean; else it goes to a person. changes: the change is rejected with your note.",
    parametersSchema: schema(["campaignId", "changeId", "verdict", "note"], {
      campaignId,
      changeId: str("The proposed change's id (from the review issue)."),
      verdict: { type: "string", enum: ["pass", "changes"], description: "pass: it goes live (limits still hold). changes: reject it." },
      note: str("What you checked (pass) or what to change (changes). Goes on the review issue."),
    }),
  },
  {
    name: "undo-ab-variant",
    displayName: "Undo A/B variant",
    description:
      "Remove a B version that was added while the campaign ran: people enrolled from now get A at that step again; people already on B finish on B. Allowed in every mode. A B version from the approved draft cannot be undone.",
    parametersSchema: schema(["campaignId", "position"], {
      campaignId,
      position: int("Step number whose live B version to remove.", 1),
      reason,
    }),
  },
  {
    name: "campaign-funnel",
    displayName: "Campaign funnel",
    description: "How many contacts are at each step (and variant), plus finished and stopped counts.",
    parametersSchema: schema(["campaignId"], { campaignId }),
  },
  {
    name: "record-step-event",
    displayName: "Record step event",
    description: "Record an open or click you saw in a real report (such as a link tracker). Never estimate. Sends, replies, bounces, complaints, deliveries (email through the email provider) and unsubscribes are recorded automatically.",
    parametersSchema: schema(["enrollmentId", "eventType"], {
      enrollmentId,
      eventType: { type: "string", enum: ["open", "click"], description: "open or click." },
      stepPosition: int("Step number it happened on. Default: the contact's current step.", 1),
    }),
  },
  {
    name: "campaign-step-analytics",
    displayName: "Campaign step analytics",
    description: "Per step: sent, delivered, replies, bounces (hard), softBounces, complaints, unsubscribes, opens and clicks. Delivered, soft bounces and complaints, and opens and clicks only where tracking is on for the sending domain, come from the email provider (through the Mailbox); they are 0 for mail sent from Gmail.",
    parametersSchema: schema(["campaignId"], { campaignId }),
  },
  {
    name: "get-campaign-steps",
    displayName: "Get campaign steps",
    description: "Read-only. Every step of a campaign, in order: step number, version (a or b), channel, delay in days, subject, body (text), html, and for WhatsApp the template reference and variables. Every version is returned as its own entry. Changes nothing.",
    parametersSchema: schema(["campaignId"], { campaignId }),
  },
  {
    name: "seed-canary-results-fixture",
    displayName: "Seed canary results fixture",
    description: "CANARY client only (client = company:canary-<id>, as create-canary-client returned it; anything else is refused). Makes, once, a sent-looking campaign for checking the Results section: step 1 has versions A and B, with a reply (with text), a hard bounce, a complaint, delivered, opens and a click; step 2 has an opt-out. Nothing is sent and every address is at canary.invalid. Asking again changes nothing. Returns the campaign id and the per-step and per-version numbers (the same as campaign-step-analytics and campaign-results) with the hand count.",
    parametersSchema: schema(["client"], { client: str("The canary client, company:canary-<id>.") }),
  },
  {
    name: "campaign-results",
    displayName: "Campaign results",
    description: "A campaign's step counts (sent, delivered, replies, bounces, softBounces, complaints, unsubscribes, opens, clicks) per step and split by step version (A and B), for all time or a date range. Reads events already recorded; collects nothing new.",
    parametersSchema: schema(["campaignId"], {
      campaignId,
      from: str("Only events on or after this date (midnight UTC), like 2026-11-01. Leave out for no start."),
      to: str("Only events before this date (midnight UTC), like 2026-12-01 (so the last day counted is the day before). Leave out for no end."),
    }),
  },
  {
    name: "set-step-html",
    displayName: "Set step HTML",
    description: "Set the HTML body of a draft's step; the plain body stays as the text version. Cancels a pending approval (ask again).",
    parametersSchema: schema(["campaignId", "position", "html"], {
      campaignId,
      position: int("Step number (1 is the first step).", 1),
      html: str("Full HTML body. The merge tokens work here too."),
      variant,
    }),
  },
  {
    name: "edit-campaign-step",
    displayName: "Edit campaign step",
    description: "Change the subject and/or the plain-text body of one step of a draft campaign; the HTML body stays as it is. Give at least one of subject or body. Cancels a pending approval (ask again) and returns the preflight of the edited campaign.",
    parametersSchema: schema(["campaignId", "position"], {
      campaignId,
      position: int("Step number (1 is the first step).", 1),
      variant,
      subject: str("New subject line (email steps)."),
      body: str("New plain-text body."),
    }),
  },
  {
    name: "set-campaign-merge-values",
    displayName: "Set campaign merge values",
    description:
      "Load the per-contact values of one of the campaign's own merge fields, such as {{offer_code}} in a redeem link. Values are keyed by the contact's email and kept for this campaign only. Every row is checked first (field like offer_code, not a built-in field; value 1-200 characters, no < > \" ' { } \\ or backtick; a value inside a link only letters, digits and . _ ~ -); one bad row writes nothing and comes back in rejected. A draft takes any change and cancels a pending approval. A running or paused campaign takes new values; a changed or removed value only for a contact not yet sent a step with the field (else stop-enrollment for that contact, set it, and a person enrolls them again). Returns counts and rowsHash (sha256 of the sorted email<TAB>value lines) to compare with your source. Load by script from the source file, never by retyping.",
    parametersSchema: schema(["campaignId", "field"], {
      campaignId,
      field: str("The field, as written in the steps without braces: offer_code for {{offer_code}}. Lower case letters, digits and _."),
      rows: { type: "array", maxItems: 1000, description: "Up to 1000 { email, value } rows. An email already set gets the new value.", items: { type: "object", required: ["email", "value"], properties: { email: str("The contact's email address."), value: str("The value for this contact.") } } },
      remove: { type: "array", items: { type: "string" }, description: "Emails whose value of this field is removed." },
      replace: { type: "boolean", description: "true: after setting rows, remove this field's values of every email not in rows (the rows become the whole set)." },
    }),
  },
  {
    name: "list-campaign-merge-values",
    displayName: "List campaign merge values",
    description: "Read back the campaign's own merge fields: per field the count, up to 1000 { email, value } rows sorted by email, and rowsHash (the same hash set-campaign-merge-values returns). Diff it against the source after a load.",
    parametersSchema: schema(["campaignId"], { campaignId, field: str("Optional. Only this field, like offer_code.") }),
  },
  {
    name: "create-campaign-template",
    displayName: "Create campaign template",
    description: "Save a reusable set of steps to start new campaigns from.",
    parametersSchema: schema(["name", "steps"], {
      name: str("Template name."),
      description: str("What the template is for."),
      steps: {
        type: "array",
        description: "Steps in order.",
        items: {
          type: "object",
          properties: {
            channel: channelParam,
            subject: stepSubject,
            body: stepBody,
            delayDays: int("Days after the previous step."),
            templateRef: str("WhatsApp only: the approved Twilio Content template SID (HX...)."),
          },
        },
      },
    }),
  },
  {
    name: "list-campaign-templates",
    displayName: "List campaign templates",
    description: "The saved campaign templates (id, name, description).",
    parametersSchema: schema([], {}),
  },
  {
    name: "create-campaign-from-template",
    displayName: "Create campaign from template",
    description: "Create a draft copying a template's steps. Pass client for a client's campaign; omit it for PiB's own work.",
    parametersSchema: schema(["templateId", "name"], {
      templateId: str("Template id from list-campaign-templates."),
      name: campaignFields.name!,
      audienceMode,
      delivery,
      ...clientParams,
    }),
  },
  {
    name: "declare-ab-winner",
    displayName: "Declare A/B winner",
    description: "Record the winning variant a person chose; new enrollments then get only it. The result includes the reply-rate suggestion. In Off and Safe a person picks it on the campaign screen; in Auto (full) an agent may when suggest-ab-winner names that version.",
    parametersSchema: schema(["campaignId", "winner"], {
      campaignId,
      winner: { type: "string", enum: ["a", "b"], description: "The variant a person chose." },
      reason,
    }),
  },
  {
    name: "clear-ab-winner",
    displayName: "Clear A/B winner",
    description: "Clear a declared winner, so new enrollments are split between A and B again. Only a person, on the campaign screen; an agent is refused in every mode.",
    parametersSchema: schema(["campaignId"], { campaignId, reason }),
  },
  {
    name: "suggest-ab-winner",
    displayName: "Suggest A/B winner",
    description:
      "Compare reply rates of variants a and b from emails the Mailbox sent. Needs 20 sends per variant, else inconclusive. It only suggests: ask a person, then declare-ab-winner.",
    parametersSchema: schema(["campaignId"], { campaignId }),
  },
  ...growthToolDeclarations(GROWTH_TOOL_OPTIONS),
];
