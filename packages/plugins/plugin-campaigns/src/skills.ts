import type { PluginManagedSkillDeclaration } from "@paperclipai/plugin-sdk";
import { withFrontmatter } from "@partnersinbiz/pib-plugin-kit";
import { CHANNELS_REFERENCE, GROWTH_LAB_REFERENCE, PRIVACY_REFERENCE, SENDERS_REFERENCE } from "./skill-references.js";

export const CAMPAIGN_SKILL = `# Campaigns

Themed email, SMS and WhatsApp programs for your company's own marketing or a client's, with the \`partnersinbiz.campaigns\` tools. You build and run them; a person approves every launch.

## Learning
The Growth Lab tools (\`performance-review\`, \`get-playbook\`, \`propose-playbook-change\`, \`decide-playbook-change\`, \`list-experiments\`, \`propose-experiment\`, \`approve-experiment\`, \`reject-experiment\`) keep a playbook per scope and test one change at a time on A/B steps. Read \`get-playbook\` before you write a campaign; it also returns \`monthlyFocus\` and \`monthlyFocusPrompt\` (the month's theme, audience, offer, proof and target metric, shared with Social, Ads and SEO): write to it, and when its state is \`none\` or \`expired\` ask the owner or flag it; never invent a focus. Details: references/growth-lab.md.

## Scope
- Own work: omit \`client\`. Client work: \`client\` is \`company:<CRM id>\` or \`contact:<CRM id>\`, never a name. \`list-campaigns\` takes the same \`client\`. Client issue titles start with \`[Client name]\`, and a client's issues open in the client's own project. One of our own brands that is a CRM company (a product or site we run under its own name) is a \`client\` too: create its campaigns with \`client: company:<CRM id>\` and give it its own sender, so they show under the brand and go out as the brand. A person marks which companies are our own brands; those need no client's yes.
- Find contacts, tags and clients with \`partnersinbiz.crm:find-records\`. New CRM contacts and clients reach Campaigns within 15 minutes. If one is "not found", wait 15 minutes and try again.

## Build
1. \`create-campaign\`: name, \`delivery\`, audience, \`client\`, optional \`startAt\` (no step is due before it).
2. For a client: \`set-sender-identity\` first (below).
3. \`add-campaign-step\` per message (\`channel\` email, sms or whatsapp; subject and body; \`delayDays\` after the previous step). \`create-ab-variant\` adds a B version; \`set-step-html\` sets an HTML body; \`edit-campaign-step\` changes the subject or plain body of a draft step (HTML stays).
4. \`preflight-campaign\` and fix what it lists, then \`request-campaign-approval\`.
- \`update-campaign\` edits a draft, including moving it to another client (or \`client: "own"\` for own work).
- Templates: \`create-campaign-template\`, \`list-campaign-templates\`, \`create-campaign-from-template\`.
- \`delivery\`: \`issue\` (a task per step, you send it), \`email\` (the Mailbox sends each email) or \`auto\` (every step goes out by itself on its channel; SMS and WhatsApp need it).

## Who it goes out as
- Own marketing may use the Mailbox's default account. A **client's** campaign needs its own sender: \`set-sender-identity\` with \`client\`, \`fromAddress\` (a Gmail mailbox the client connected, or a send-only address on the client's sending domain: \`list-mailboxes\` shows both), \`fromName\`, \`replyTo\`, and \`smsFrom\` / \`whatsappFrom\` for texts. Without it the campaign cannot be approved or sent: it never goes out from the company's own Gmail or number. \`list-sender-identities\` shows what is set; \`remove-sender-identity\` removes one.
- The approver sees the real sender on the approval ("Sent as"). Details: references/senders-and-unsubscribe.md.

## Audience
- \`audienceMode\`: \`tags\` (contacts with any of \`audienceTags\`), \`client_contacts\` (the people at the client company, narrowed by tags), \`client_contact\` (the client contact alone), \`client_list\` (the people on the client's own list, never our contacts; approved and launched like any audience, and a member who unsubscribes, bounces or texts STOP gets no further step).
- Tags mode with no tags means **all CRM contacts**. It launches only when the approval says "All contacts (N)" and a person approves. Prefer tags.
- Unsubscribed and bounced addresses are never enrolled, emailed or given a step issue. The do-not-email list is **per sender**: someone who unsubscribed from a client's list can still get the company's own or another client's mail; a hard bounce stops every sender.
- \`enroll-contact\` adds one contact: only someone who fits the approved audience and agreed to hear from us.
- A person asks what we hold about them: \`export-person-data\` with their email or phone gives the client lists they are on and their opt-ins. Check it is them before you share it. An erasure comes from the CRM and also removes their list rows.

## Writing the emails (POPIA)
For a client's campaign, read \`partnersinbiz.crm:get-client-profile\` first (brand voice, audience, banned words). Every email must:
- say who we are: the business name (the client's, for client work) and a real person;
- say why they get it (they are a client, asked about something, signed up);
- make no claims we cannot back up, and use honest subjects.
The plugin adds a footer to every email: who sent it, the person's own unsubscribe link and "reply STOP". With \`email\` or \`auto\` delivery it adds it when it sends (and the unsubscribe header too); with \`issue\` delivery the step issue you get already ends with it, so send the text as written and never cut it. Do not write your own opt-out line in the step text.
Merge tokens: \`{{first_name}}\`, \`{{last_name}}\`, \`{{name}}\`, \`{{company}}\`, \`{{email}}\`, \`{{unsubscribe_url}}\`. Add a fallback for a missing value: \`{{first_name|there}}\` gives "there". Use the fallback in greetings. A misspelt or unknown token is a preflight error, and a running campaign holds the message rather than send it.
A campaign's own field (one value per person, such as an offer code): write its name in double braces in the step, as with first_name (field \`offer_code\`; a link may carry it, as in an App Store redeem link ending \`&code=\` and the token), then load the values by script with \`set-campaign-merge-values\` (\`field\`, \`rows\` of \`{ email, value }\`, \`replace\` for the whole set), and check the load with \`list-campaign-merge-values\`: diff its rows (or \`rowsHash\`) against the source. No fallback on such a field. Preflight names everyone without a value (\`merge-missing\`), a value a link cannot carry and shared values; launch refuses until every person has one (or launch with \`contactIds\` of those who do). After someone was sent the field their value is fixed: pause, \`stop-enrollment\`, set it, \`enroll-contact\` again.

## SMS and WhatsApp
- Opt-in only: a person is texted only with an opt-in on record for that sender and channel. Record what you saw with \`record-channel-consent\` (evidence required; never record an opt-in you did not see). Without opt-ins the approval says nobody can receive it.
- Texts go out only inside the send window (Mon-Fri 08:00-20:00, Sat 09:00-13:00, never Sunday), always say "Reply STOP to opt out." (added unless the text already tells them to reply STOP), and a STOP word stops that sender's campaigns for the person at once. Use \`suppress-phone\` for an opt-out said any other way.
- WhatsApp first messages need an approved template: \`templateRef\` and \`templateVars\`. Keep SMS under 3 parts; a smart quote or emoji makes it 70 characters a part.
- A launch refuses a channel that is not set up (Twilio on the Setup page, which only a person can create). Details and limits: references/channels.md.

## Approval and launch
- \`preflight-campaign\` runs the checks an approval request runs: every step complete, a client sender, a configured channel, the unsubscribe, the sender's domain health, working links, and who can receive each channel. Errors block the request; warnings go to the approver.
- \`request-campaign-approval\` opens the approval issue with the audience and its count, delivery, who it goes out as, start date and every step. With a Reviewer it checks first and gives its verdict with \`review-campaign-approval\` (Reviewer only): pass hands it to the person, changes sends it back with a Revise task; nobody but a person approves.
- Approval happens on the campaign screen: a person opens the campaign (the Cockpit's "Waiting on you" item links there) and clicks **Approve and launch**, or **Send back**. The campaign launches by itself and a comment says how many were enrolled. If it cannot launch, it stays in Waiting on you with the reason. A client's campaign needs the client's written yes recorded on that screen; a hand-marked issue does not launch it.
- The Reviewer gives its verdict only with \`review-campaign-approval\`; it never marks the approval issue done.
- Adding people to a list or tagging contacts is not a send and needs no send approval.
- A person **cancels** it: you get a "Revise campaign" issue. Read their comments, fix the draft and request approval again. Cancel the revise issue instead when they said to drop the campaign.
- Changing a draft after asking (steps, HTML, audience, sender, delivery, dates) cancels that approval (\`approvalReset: true\`). Request again.
- \`launch-campaign\` is only for a paused campaign (it enrolls audience contacts not in it yet) or an approved draft that has not launched.

## Feed digest
- \`create-feed-digest\` drafts one email from an allow-listed RSS feed (\`digestFeedUrls\` in the settings): up to 10 new items, newest first, to 1 to 5 \`audienceTags\`, then opens the normal launch approval. A weekly routine calls it. The approver checks the items and links; an item is used only once a digest holding it launches, so a cancelled or refused draft keeps its items. While a digest is still a draft a new call returns that draft. If \`approvalOpened\` is false, fix the \`errors\` and call \`request-campaign-approval\`.

## Running
- \`issue\` delivery: each due step opens an issue for you with the email filled in for that contact, ending with who we are and their own unsubscribe link (the footer): send it whole. Send it (\`partnersinbiz.mailbox:create-draft\`, then \`send-draft\` when your delegation allows), then mark the issue **done**: that moves them to the next step. **Cancel** the issue to stop the campaign for that contact.
- \`email\` and \`auto\` delivery: the plugin sends each due step. A failed send opens "Email not sent" (or "SMS not sent") for you: fix the cause, then mark it done (or cancel to stop). An SMS or WhatsApp result that is unknown is never repeated by itself: check the Twilio log first.
- \`pause-campaign\`, \`resume-campaign\`, \`complete-campaign\` control the whole campaign. A pause records that you paused it.
- Each campaign has a mode: Off, Safe or Auto. New campaigns start in Safe and nobody creates one in Auto. \`set-campaign-mode\` may lower it (Auto to Safe, Safe to Off), never raise it: ask a person to raise it on the campaign screen.
- What the mode lets you do: in Off only pause, \`stop-enrollment\` and suppress; in Safe also create and edit drafts, enroll into a draft, ask for approval and read results. In Auto also: \`declare-ab-winner\` only for the version \`suggest-ab-winner\` names; \`resume-campaign\` only after your own pause; \`complete-campaign\` only when no enrollment is still running. In every mode a person launches (also a client's or a paused campaign), resumes after a person's or an automatic pause and enrolls into a running campaign. When a call is refused, say so on the campaign's task and stop: a person does it on the campaign screen.
- Give a \`reason\` (one sentence) on pause, resume, complete, winner and mode calls: it goes into the campaign's record of changes.

## The weekly loop
The weekly "Campaign review" issue (one per scope and ISO week) and an automatic pause wake you. Per running campaign:
1. **Measure**: \`campaign-step-analytics\`, \`suggest-ab-winner\`.
2. **Propose**: at most one open change per campaign, on the review issue: step, expected effect, the numbers.
3. **Apply**: when \`suggest-ab-winner\` names a winner, in Auto \`declare-ab-winner\` with it and a reason; in Safe propose it for a person. Record the result in the playbook (Growth Lab tools).
4. **Stop or ask** on the review issue, changing nothing, when: the automatic pause tripped; a test ran 21 days without a result; the mode needs a person; under 50 sends. Never write new copy for a running campaign here.

## Replies
- With Jev: interested or a question stops this campaign for them and opens "Reply from" for you: answer, then log it in the CRM. Not now stops it. Unsubscribe stops that sender's campaigns and adds the address to the do-not-email list. A bounce stops and suppresses. Out of office moves the next step 5 days.
- Jev unsure or not set up: "Check reply from" asks you to read it and choose: \`suppress-address\` (they want no more email), \`stop-enrollment\` (not now, or they want a person), or leave it running.
- A text reply opens the same issue with the message in it. You cannot answer a text from here: call or email them, then record it.
- Record what you did with \`log-reply\` (messageId from the issue, outcome \`answered\` with the mailDraftId, or \`no-reply-needed\` for an automatic reply), then mark the issue done.

## Closing your issues
When you close an issue this module opened, it checks the work; if it reopens, it lists what's missing: finish those.
- Step issue or "Email not sent": the contact moved on (closing it does that) or was stopped.
- "Revise campaign": the draft changed after the refusal and approval was asked again.
- A reply: answered or a decision logged with \`log-reply\`, the contact stopped, or the address suppressed.
- Waiting on a person (a question only the owner can answer)? Leave the issue blocked and say who must do what.

## Do-not-email and do-not-message lists
- \`suppress-address\` records any opt-out you see anywhere ("stop", "remove me", a complaint) at once. Pass \`client\` for the sender they unsubscribed from; without it the opt-out is for every sender. It stops their campaigns and tells the CRM and the Mailbox. (\`partnersinbiz.crm:set-email-status\` does the same for a CRM contact.)
- \`suppress-phone\` is the same for SMS and WhatsApp.
- Opt-outs and hard bounces from the CRM and the Mailbox apply here too. A person's erasure request removes their campaign data (references/privacy.md).

## Results
- \`seed-canary-results-fixture\` (canary client only, no send: a campaign with replies, a bounce, a complaint, an opt-out and an A/B step, to check the Results numbers against).
- \`get-campaign-steps\` (read only): every step of a campaign with its subject, text body and html, one entry per version (A and B). Read it before you edit a step.
- \`campaign-stats\`, \`campaign-funnel\`, \`campaign-step-analytics\`, \`campaign-results\` (per step; campaign-results also splits A and B and takes a from and to date; per step: sent, delivered, replies, hard and soft bounces, complaints, unsubscribes, opens, clicks). \`record-step-event\` only for an open or click from a real report; never estimate. Replies, bounces, unsubscribes and SMS delivery are captured; for email through the email provider so are delivered, soft bounces, complaints and, only when tracking is on for the sending domain at the provider, opens and clicks (nothing here switches tracking on).
- A/B: \`suggest-ab-winner\` (20 sends per variant, else inconclusive). A person picks the winner: ask with the suggestion, then \`declare-ab-winner\`. A person may \`clear-ab-winner\`. \`undo-ab-variant\`: a B added while running stops for new people.

## Never
- Never mark an approval issue done, email or text a suppressed address, text anyone without a recorded opt-in, send a client's message from the company's own account, launch to all contacts without the approval saying so, invent numbers, or copy mailbox credentials or the Twilio token into an issue.
`;

export const SKILLS: PluginManagedSkillDeclaration[] = [
  {
    skillKey: "campaigns",
    displayName: "Campaigns",
    slug: "pib-campaigns",
    description: "Build, get approved and run email campaigns for your company or a client, within POPIA.",
    markdown: withFrontmatter(
      { name: "pib-campaigns", description: "Build, get approved and run themed email, SMS and WhatsApp campaigns for your company or a client: sender identity, audience, POPIA-safe copy, opt-ins, launch on approval, step issues, replies and the per-sender do-not-contact lists." },
      CAMPAIGN_SKILL,
    ),
    files: [
      { path: "references/channels.md", content: CHANNELS_REFERENCE },
      { path: "references/senders-and-unsubscribe.md", content: SENDERS_REFERENCE },
      { path: "references/privacy.md", content: PRIVACY_REFERENCE },
      { path: "references/growth-lab.md", content: GROWTH_LAB_REFERENCE },
    ],
  },
];
