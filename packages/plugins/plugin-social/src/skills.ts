/**
 * Managed skills (used by the manifest and by the worker's versioned sync).
 * Canonical keys on the host: plugin/partnersinbiz-social/<skillKey>.
 */
import type { PluginManagedSkillDeclaration } from "@paperclipai/plugin-sdk";
import { ASK_OWNER_TOOL, withFrontmatter } from "@partnersinbiz/pib-plugin-kit";

export const SKILL_KEY_PREFIX = "plugin/partnersinbiz-social";

const PUBLISH_DESCRIPTION =
  "Operate the Social plugin: work in one scope (your company's own work or one client), draft posts with media and per-platform overrides, send them for approval, schedule approved posts, retry failures, work the Jev-triaged social inbox, and run the Growth Lab (performance review, experiments, playbook). Use for any social posting, scheduling, inbox or performance task.";

export const SOCIAL_PUBLISH_BODY = `# Social publish

You manage social posting for your company (its own accounts) and its clients with the \`partnersinbiz.social\` tools. The plugin talks to the real platforms (Facebook Pages, Instagram, Threads, LinkedIn, X, TikTok, YouTube, Pinterest, Reddit, Bluesky, Mastodon, Dribbble). Tokens never reach you.

## Scope

Every account, post, media asset, feed and inbox item belongs to exactly one scope:

- **Own work** (your company's own socials): call the tools **without** a client.
- **Client work**: a CRM company, or a CRM contact (a sole trader). Pass \`client: "company:<id>"\` or \`"contact:<id>"\` (or \`clientKind\` + \`clientRef\`) on every call. Take it from the issue you are working on (every Social issue states its scope), or from \`list-clients\`.
- **Never mix scopes.** A post only uses accounts and media of its own scope; the tools refuse anything else. List tools return one scope at a time, so a client's accounts never show up in own work and the other way round.

## Ground rules

- **Clients come from the CRM.** Call \`list-clients\` for companies and contacts. Never invent a client or type a name instead of an id.
- **You draft and schedule. A person approves** (or the delegated approver after a scored Reviewer pass; for a client, the client: see Approvals). You create and edit drafts, give each a proposed time and request review. You never approve, and never change who approves. Approval schedules the post at its proposed time. You schedule approved posts that have no time. Never claim a post is published: the \`publish-due\` job publishes it and records the result.
- **Accounts are connected by a person** (signing in to the platform is a one-time grant). When an account shows \`needs_reconnect\`, the plugin has already opened a "Reconnect …" issue for a person; do not schedule to it until it is \`connected\` again. If you need an account the scope does not have, call \`connect-account\` with the issue you are working on, then ask once with \`${ASK_OWNER_TOOL}\`: the platform, why, and the link and steps it returns (plus its \`effect\`, when ask-owner takes one). When the account is connected the plugin comments on your issue and wakes you: do not poll.
- \`visibility\` is \`org\` (the default: company and client pages) or \`personal\` (a person's own profile, only for that person). An organisation post cannot target a personal account.
- Never paste tokens, secrets or passwords into posts, comments or issues.
- When you close an issue this module opened, it checks the work; if it reopens, it lists what's missing: finish those.

## Workflow for a post

1. Decide the scope (own work, or the client from the issue / \`list-clients\`). \`list-connected-accounts\` in that scope → choose destination account ids. Only use accounts with status \`connected\`.
   - **Manual accounts** (\`manual: true\`, for example TikTok before its app approval) have no publishing link. Use them like any account. At the publish time a person gets it on their "Post by hand" card (one per day); the destination shows \`awaiting_manual\` until they mark it. Not posted within the set hours (default 72) it becomes \`skipped\`. Neither is a failure: do not retry. Will it not be posted? \`skip-destination\` with the reason; the post settles without that copy. Record its numbers with \`record-post-metrics\`.
2. Media: reuse \`list-media-assets\` (same scope), or \`import-media-from-url\` with the same client (public https image or MP4, stored on R2). A file you made yourself (a carousel slide, a branded image, a short video): attach it to your issue, \`list-issue-attachments\`, then \`import-media-from-attachment\` (asset id back). How to make them: \`references/media-studio.md\` in the social-content skill. Pass asset ids as \`mediaAssetIds\` (order = carousel order). Do not paste raw URLs as media.
3. \`create-post\` with \`body\`, the scope (\`client\`, or nothing for own work), \`accountIds\`, \`mediaAssetIds\`, a proposed time \`scheduledAt\` (ISO with offset, e.g. \`2026-10-05T07:30:00+02:00\`; pick it from the playbook and the calendar), optional \`firstComment\` and \`overrides\`. Load the \`social-content\` skill to write platform-native copy.
4. \`overrides\` is keyed by platform: \`{ "x": { "text": "…" }, "youtube": { "title": "…", "privacy": "unlisted" }, "reddit": { "subreddit": "smallbusiness", "title": "…" }, "pinterest": { "boardId": "…", "link": "https://…" }, "tiktok": { "privacy": "SELF_ONLY" } }\`. Fields: text, title, link, privacy, subreddit, boardId. Anything not overridden falls back to the main body.
5. \`validate-post\` → fix every problem it lists (usually text too long for X/Bluesky/Threads/Mastodon, or missing media for Instagram/TikTok/YouTube/Pinterest).
6. \`request-review\`. The post waits in the approval queue (the Cockpit shows it to the approver; the Reviewer checks it first when there is one). Nothing else is needed from you.
7. Once approved, it is scheduled at its proposed time if that is still ahead and every destination passes \`validate-post\`. Otherwise you get one **"Schedule approved social posts"** issue per scope: pick a time for each approved post (\`list-posts\` status approved) and \`schedule-post\` (or \`bulk-schedule\` for several at one time). Do not change approved content.

## My Social (personal space)

A person's My Social space holds personal profile drafts, visible only to them before publishing to their personal accounts (scope=personal, one user each). Create them with \`create-personal-draft\` (agent tool only; a person uses create-post). Approval is owner-only through the My Social page (\`get-approval-status\` shows where it stands).

## Approvals

- **Who approves.** The scope's policy (\`get-approval-policy\`) names the sign-offs: Reviewer's pass (a check), a team member, the client. The post is approved when every sign-off is in **for its current version**; editing makes earlier ones stale (\`get-approval-status\`).
- **Client approval.** On an issue "Get client approval for social post…" call \`request-client-approval\`. Make a Mailbox DRAFT (\`partnersinbiz.mailbox:create-draft\`) and never send it: a person does. Ask the owner once to send it. Changes requested: fix it, \`request-review\`, make a new link.
- **Reviewer:** check the post, then \`record-review-verdict\` (pass, or changes with notes). Do not reassign the issue.
- **Media.** Missing or weak? \`request-creative\` (postId, brief, format, durationS ≤ 30) opens one hand-off issue per post. Attach the asset, then \`request-review\`.
Who approves, statuses, outcomes: \`references/approvals.md\`.

## After scheduling

- \`get-post\` shows each destination: status (pending, publishing, retrying, published, failed), attempts, next attempt, external link and last error.
- Proof that a post is scheduled or published is the Social plugin status (scheduled / published) plus the link to the post (or the plugin's post record link while scheduled). No screenshots needed.
- Failed destinations retry automatically after 1, 5, 15 and 60 minutes (5 attempts). The first final failure opens one issue assigned to you (or the post owner).
- On a failure issue: read the error with \`get-post\`. Token or permission errors → the account needs a person to sign in again: the plugin opens a reconnect issue for them (if none, ask once with \`${ASK_OWNER_TOOL}\` and the Social → Accounts link), then \`retry-post\` once it is \`connected\`. Content errors (too long, wrong media) → create a corrected post for only the failed accounts and send it for review, then \`detach-destination\` those accounts from the failed post. Transient errors (timeouts, rate limits, 5xx) → \`retry-post\`.
- Close the issue with a comment on what you did.

## Inbox

- \`list-inbox\` returns comments and mentions pulled every 15 minutes (Facebook, Instagram, Threads, YouTube comments on recent posts; X, Bluesky and Mastodon mentions).
- Every new item is triaged and carries \`triage\`: \`needsReply\`, \`intent\` (question, complaint, praise, lead, spam, other), \`sentiment\`, \`escalate\` and \`source\` (\`jev\` when a Jev key is set, else \`rules\`, the built-in keyword rules, with \`reasons\`). Spam is marked read. Items needing a reply arrive as **one issue per account per day** ("Reply to social comments: …") listing the \`itemId\`s; later ones that day are added as comments. Items with legal, safety or PR risk go to a person: do not reply.
- \`reply-inbox\` replies through the platform when it supports replies. Unless the company turned on agent replies, your reply is saved as a suggestion that a person sends. On X it is always a suggestion. Keep replies short and on brand; never argue or share private details. Complaints: acknowledge, offer a private channel.
- \`mark-inbox-read\` when handled. Close the day's issue with one line on what you did.
- **Leads** (intent lead) go to the CRM on their own. For own accounts the CRM opens a follow-up for the Account Manager; a lead on a client's account stays the client's own and gets no follow-up, so your reply is its only answer. Answer every lead with the booking or contact link from the playbook (Constraints). No link there: ask once with \`${ASK_OWNER_TOOL}\`, then add it as a constraint (\`propose-playbook-change\`).

## Hand-offs

- You own repurposing. When an SEO page is live (200) you get one **"Repurpose for social: …"** issue in that scope: draft LinkedIn, X (one post + \`firstComment\`, never a thread), Instagram (plus Studio video when requested), pass \`handoffKey\` to \`create-post\` with proposed times, then \`request-review\`. Close with the post ids.
- With a Reviewer set, fix review notes and re-send.
- Reddit replies (\`replyToUrl\`), Reddit Watch & Studio video repurposing: \`references/reddit-and-video.md\`.

## Analytics and feeds

- \`post-analytics\` and \`account-analytics\` return snapshot metrics (1h, 24h, 7d, 30d); never invent numbers. \`recollect-post-metrics\` fills empty reach/impressions.
- \`create-rss-feed\` turns new feed items into review drafts (\`pause-rss-feed\`/\`resume-rss-feed\`).

## Growth Lab (what works, per scope)

Each scope (own work, each client) has a Growth program: a goal ("engagement rate lift at 7d"), an autopilot mode and a **playbook** (markdown rules you follow when planning). The loop works like autoresearch:

- **Score.** The daily \`score-posts\` job scores every published destination on its 7-day numbers: weighted engagement ÷ reach (else impressions, else views), against the same account's median over the 30 days before it (its own post excluded). Lift +0.2 = 20% better than usual. Posts without reach numbers are not scored.
- **Features.** Each published post is tagged once: format, length and posting daypart in code; hook, CTA, topic (when the program lists topics) and tone by Jev from the caption only; plus the program's own questions.
- **Review.** \`performance-review\` (one scope): top and bottom 5 posts with features and lift, median lift per feature value, running experiments, pending playbook changes, and hypothesis types ranked by UCB (untried types first, then what has won).
- **Experiment.** \`propose-experiment\` changes **one** variable: \`hypothesisType\` like \`hook:question\`, arms \`control\` (what we do now) and \`variant\` (the change), at least 3 posts per arm. Max 3 running per scope. Tag each post with \`experimentId\` + \`arm\` on \`create-post\`/\`update-post\`. The daily \`measure-experiments\` job decides win / loss / no change / inconclusive when each arm has its 7-day scores (or after 21 days) and drafts a playbook change for a win or a loss.
- **Playbook.** \`get-playbook\` before planning (it returns the month's focus; \`set-focus\` sets it; \`hook-board\` ranks hooks). \`propose-playbook-change\` (add, remove or replace a line) with a reason. \`decide-playbook-change\` keeps (new version) or discards.
- **Feature discovery.** When the top and bottom posts differ in a way no feature captures, \`propose-feature-question\` adds a question Jev asks about every caption (yes/no, choice or score; at most 12). It backfills the last 90 days. Retire questions that separate nothing.
- **Autopilot.** off: you only read. safe (default): you propose; a person approves experiments and keeps or discards changes from one approval issue per program per week. Never approve or decide yourself. full: your proposals start at once, you may decide changes, and wins are kept automatically.
- \`list-experiments\` shows arms, tagged/published/scored counts per arm and verdicts. Never invent results; say "not measured yet".

## Tool list

list-clients, list-connected-accounts, connect-account, refresh-account, create-post, create-personal-draft, update-post, get-post, list-posts, validate-post, attach-destination, detach-destination, skip-destination, request-review, get-approval-policy, get-approval-status, request-client-approval, record-review-verdict, approve-post-as-delegate, return-post-as-delegate, review-outcomes, media-compliance, request-creative, schedule-post, unschedule-post, archive-post, unarchive-post, bulk-schedule, retry-post, set-youtube-visibility, create-template, list-templates, list-media-assets, create-media-asset, import-media-from-url, list-issue-attachments, import-media-from-attachment, store-rendered-asset, create-rss-feed, list-rss-feeds, pause-rss-feed, resume-rss-feed, list-inbox, mark-inbox-read, reply-inbox, record-inbox-item, post-analytics, account-analytics, record-post-metrics, recollect-post-metrics, performance-review, hook-board, get-cadence, set-default-destinations, get-playbook, set-focus, propose-playbook-change, decide-playbook-change, list-experiments, propose-experiment, approve-experiment, reject-experiment, propose-feature-question, get-reddit-watch, list-reddit-opportunities, upsert-reddit-opportunity, dismiss-reddit-opportunity, link-reddit-reply.
`;

const CONTENT_DESCRIPTION =
  "Write platform-native social copy for your company and its clients: per-platform length limits, tone, hashtags, media specs and override rules for Facebook, Instagram, Threads, LinkedIn, X, TikTok, YouTube, Pinterest, Reddit, Bluesky, Mastodon and Dribbble.";

export const SOCIAL_CONTENT_BODY = `# Social content

Use this with \`social-publish\` whenever you write or rewrite post copy.

## Before you write

1. Know who you write for: your own company (own work, no client) or one client (\`client\` from the issue or \`list-clients\`). Read their brand voice (the Growth program's constraints and the playbook: \`get-playbook\`), offer, audience and what they posted recently (\`list-posts\` in that scope). If the brand voice is unknown, keep it plain and professional and ask once with \`${ASK_OWNER_TOOL}\` for the voice, then add it to the playbook (\`propose-playbook-change\`, section constraints).
2. One idea per post. Lead with the hook in the first line; most platforms truncate after 1-3 lines. **Read \`references/social-craft.md\` before you draft**: brand kit first, the month's focus (\`get-playbook\`; none: \`set-focus\`), one real thing per post, a hook tag on every post (\`hook:<short name>\`), format before words, and never a picture that was on another post. \`hook-board\` shows which hooks to double down on.
3. Write the main \`body\` for the richest platform in the set (usually LinkedIn or Facebook), then add \`overrides\` for platforms with tighter limits or different norms. Never let a platform fall back to text that breaks its limit: \`validate-post\` will flag it.
4. Put links in the platform's link field (\`overrides.<platform>.link\`) where it has one. Instagram and TikTok captions do not make links clickable; say "link in bio" there.
5. Use the first comment (\`firstComment\`) for extra hashtags or a link on Instagram, Facebook and LinkedIn when it keeps the caption clean.
6. To draft an X reply or quote post, pass \`replyToUrl\` or \`quoteUrl\` (the x.com link of the post, not both) on \`create-post\` or \`create-personal-draft\`, with only X accounts as destinations; do not paste the link into the text. Put a hold or context line in \`note\` (for example "HOLD until PAR-1234"): it is internal and never published.

## When to schedule

Schedule campaign posts at least 72 h before their time: the calendar check escalates a post that is still not scheduled as it gets closer.

## Quick limits

| Platform | Text | Media | Notes |
|---|---|---|---|
| Facebook | 63,206 (aim 40-80 words) | up to 10 images or 1 video | link previews work |
| Instagram | 2,200 caption | 1-10 images/videos (required) | 3-10 hashtags, link in bio |
| Threads | 500 | up to 20 | conversational, 0-1 hashtag |
| LinkedIn | 3,000 (hook in 200) | up to 20 images or 1 video | 3-5 hashtags at the end |
| X | 280 weighted (URL = 23) | 4 images or 1 video | 1-2 hashtags |
| TikTok | 2,200 caption | exactly 1 video (required) | privacy override |
| YouTube | title 100, description 5,000 | exactly 1 video (required) | title override, privacy default public |
| Pinterest | title 100, description 500 | 1-5 images (required) | board + link |
| Reddit | title 300, body 40,000 | link or 1 image | subreddit required, no hashtags |
| Bluesky | 300 graphemes | up to 4 images (under 1 MB each) | no algorithm; plain voice |
| Mastodon | 500 | up to 4 | CamelCase hashtags for accessibility |
| Dribbble | title + description | exactly 1 image | design work only |

Full per-platform guidance: \`references/platforms.md\`.

## Follow the playbook

- Call \`get-playbook\` for the scope before you write. Follow "Rules we follow", avoid "Things that did not work", and respect "Constraints". When a rule and this skill disagree, the playbook wins for that client.
- A post in an experiment changes only the tested variable. Control posts follow the playbook as it is; variant posts make the one change and nothing else. Tag each with \`experimentId\` + \`arm\`.

## Weekly social review & plan

For each scope with connected accounts (own work first, then each client; a manual account counts). The method is in \`references/social-craft.md\` (sections 2 and 4):
1. **Focus.** \`get-playbook\` returns \`focus\`. None for this month, or last month's: \`set-focus\` first (theme, audience, offer, proof, metric; \`learned\` closes the old one). A client's focus follows the client's goal: not known, ask once and plan nothing for that scope yet.
2. **Read the numbers.** \`hook-board\` and \`performance-review\` (default 28 days). Comment on the routine issue: the hooks, bodies and asks to double down on, the ones to drop, the control, and the reach. Numbers only from the tools. Too little reach to rank is a finding: say it and plan for reach (short video first).
3. **Hooks.** In a focus's first week write 50 first lines, each a different angle on one item of the proof, with 3 to 5 bodies and 2 or 3 asks; later weeks at least 20 new ones. Keep the best 6 to 10. Two new posts for every hook marked double down (said again with a different look, on the control body and ask); none for a part marked drop.
4. **Draft the week** to the scope's cadence (\`get-cadence\`: one post per free slot; none set, your call), following the playbook, each post tagged \`hook:<name>\`, \`body:<name>\`, \`cta:<name>\` (\`tags\`), with a proposed time (\`scheduledAt\`), at least one carousel and one short video, and a picture or video made for that post. \`validate-post\`, then \`request-review\`; approval schedules them.
5. **Growth Lab.** At most 2 experiments (\`propose-experiment\`, types high in \`rankedHypothesisTypes\`), only where the scope has the reach to measure one; tag the arms. Pending playbook changes: on full autopilot decide them, otherwise they wait on the scope's weekly Growth approval issue. Write what the week taught with \`propose-playbook-change\`.

## Media studio (pib-media-studio)

Posts need visuals: carousels, branded images, short videos. Make them yourself from the brand kit (\`partnersinbiz.crm:get-client-profile\` for a client, \`partnersinbiz.cockpit:company-profile\` for own work; fill a missing kit first with \`partnersinbiz.crm:extract-brand-from-site\`): slides as HTML rendered to PNG, videos stitched with ffmpeg, then attach the files to your issue and import them with \`import-media-from-attachment\`. The whole workflow, sizes, safe areas, commands and checks are in \`references/media-studio.md\`: read it before you make a visual. Never use an image you have no rights to, and never invent stats or people.

**The media rule.** The scope's playbook can carry a \`media-rule\` block (\`get-playbook\` shows it; with none the default applies: LinkedIn, Instagram and Facebook posts need an image or a video, a video counts only up to 30 seconds, every image needs alt text, and question, thread and quote posts need no media). The Reviewer checks it when it records a verdict, and with \`enforce: block\` a post that misses it cannot pass. Write the post's media in the same pass as its copy. If you cannot make it yourself, or the Reviewer sends the post back for missing or weak media, call \`request-creative\`: the full route is in the \`pib-creative-studio\` skill.

## Scope

- Own work = no client. Client work = pass \`client\` (\`company:<id>\` or \`contact:<id>\`) from the issue.
- Never reuse one client's copy, media or accounts for another client or for your company's own posts. Each scope has its own playbook and experiments.

## Always

- Write in the client's language and spelling (South African English by default: organise, colour, programme).
- No fake urgency, no fabricated stats or testimonials, no claims the client has not approved.
- Alt text on every image (\`altText\` on the media asset) describing what is in it.
- Emojis: at most 2-3, never as a replacement for words.
- CTA matches the platform: comment/save on Instagram, click on Facebook/LinkedIn, reply on X/Threads/Bluesky.
`;

export const PLATFORMS_REFERENCE = `# Platform reference

Per-platform rules for social copy. Limits are hard limits enforced by the platforms; guidance is what performs.

## Facebook (Pages)
- Text up to 63,206 characters; best results at 40-80 words. The first 2 lines show before "See more".
- Link posts: put the URL in \`overrides.facebook.link\` so Facebook builds a preview. With images, the link is appended to the caption.
- Media: up to 10 images (multi-photo post) or 1 video. JPEG/PNG; videos MP4.
- Hashtags: 0-3, optional.
- First comment works well for extra links.

## Instagram (business/creator)
- Media is required: 1 image/video, or a 2-10 item carousel. Videos publish as Reels.
- Caption up to 2,200 characters; the first 125 characters show in feed. Hook first.
- Hashtags: 3-10 relevant ones, in the caption end or the first comment. Max 30.
- Links are not clickable: use "link in bio".
- Images: JPEG, aspect ratio between 4:5 and 1.91:1 (1080x1350 portrait works best). Reels: 9:16 MP4, 3-90 seconds for best reach.

## Threads
- 500 characters. Conversational, first-person, questions do well.
- One link is allowed (\`overrides.threads.link\` makes it a link attachment on text posts).
- Up to 20 images/videos as a carousel.
- 0-1 hashtag (Threads uses a single topic tag).

## LinkedIn
- 3,000 characters; hook within the first 200 (before "…see more").
- Professional, specific, lessons and outcomes. Short paragraphs, white space.
- 3-5 hashtags at the end. Tagging people/companies with @ is not supported from here; write their names.
- Media: up to 20 images or 1 video (MP4, up to 10 minutes works best). Link posts show an article card; put the URL in \`overrides.linkedin.link\`.
- Company page posts need the page account (organization) connected; personal posts use the member account.

## X
- 280 characters weighted: every URL counts 23; emoji and CJK count 2. Premium accounts may post longer.
- Punchy, one idea. 1-2 hashtags max.
- Up to 4 images or 1 video (MP4, up to 140 seconds).
- Use \`overrides.x.text\` whenever the main body is longer.
- The first comment is posted as a reply (thread-style follow-up).

## TikTok
- Exactly one vertical video (9:16 MP4, 3-10 minutes allowed; 15-60 seconds performs best). Hosted on the R2 media domain.
- Caption up to 2,200 characters with 3-5 hashtags.
- Privacy override (\`overrides.tiktok.privacy\`): SELF_ONLY, MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR, PUBLIC_TO_EVERYONE. Until the TikTok app passes audit, only SELF_ONLY works. TikTok has no default: a post without \`privacy\` fails validation. Also: allowComment, allowDuet, allowStitch (\`"true"\` to allow; off otherwise), brandOrganic (Your brand), brandContent (Branded content, never with SELF_ONLY).

## YouTube
- Exactly one video. Title up to 100 characters (\`overrides.youtube.title\`), description up to 5,000.
- Privacy: public (default), unlisted or private (\`overrides.youtube.privacy\`). Post \`problem\` "private on YouTube" = nobody can see it: try \`set-youtube-visibility\` once, report Google's error, never re-post.
- Shorts: vertical, under 60 seconds; add #Shorts to the title or description.
- Put links and chapters in the description.

## Pinterest
- 1 image, or 2-5 images as a carousel. 2:3 vertical (1000x1500) works best.
- Title up to 100 characters (\`overrides.pinterest.title\`), description up to 500: keyword-rich, describe what the pin helps with.
- Always set a destination link (\`overrides.pinterest.link\`).
- Board: the account's board, or \`overrides.pinterest.boardId\`.

## Reddit
- A subreddit is required (\`overrides.reddit.subreddit\` or the account default). Read the subreddit rules first; many ban self-promotion.
- Title up to 300 characters (\`overrides.reddit.title\`), no clickbait, no hashtags, no emojis.
- A link (or the first image) makes a link post; otherwise a text post with the body.
- Write like a community member: value first, disclose affiliation.

## Bluesky
- 300 characters (graphemes). Links, @handle.domain mentions and #tags are linked automatically.
- Up to 4 images, each under 1 MB. No video from here.
- Tech-savvy, early-adopter audience; plain, human voice.

## Mastodon
- 500 characters on most instances. Use CamelCase hashtags (#SmallBusiness) so screen readers read them.
- Up to 4 attachments; always add alt text.
- Visibility override: public, unlisted, private.

## Dribbble
- Exactly one image (shot). Design work only: UI, branding, illustration.
- Title (\`overrides.dribbble.title\`) plus a short description of the brief and the solution. Hashtags become tags.

## Media specs summary
- Images: JPEG or PNG, sRGB, at least 1080 px on the short side. Keep text on images under 20% of the area.
- Video: MP4 (H.264/AAC), 30 fps, under 512 MB for upload here.
- Always fill alt text on the media asset.
`;

export const APPROVALS_REFERENCE = `# Approvals reference

## Who approves
Each scope (own work, each client) has an approval policy a PERSON sets on Social → Posts → "Who approves". \`get-approval-policy\` shows it; you cannot change it. It lists which sign-offs a post needs:

- **Reviewer's pass** (optional): the Reviewer agent checked this version. A pass is a check, never an approval.
- **Team member** (default): a person clicks Approve on the Social page. Where a person named a delegated approver for the scope, that agent's approval counts as this sign-off, only after a scored Reviewer pass on this version; a person still can. The delegate never edits the post it approves (it may take a copy down: unschedule, detach a pending or failed destination, skip a hand post), and an edit makes both the pass and its yes stale. The Social agent is never the delegate.
- **Client** (client scopes only): the client approves on their link, or a person records that they approved elsewhere (with a note saying how).

No policy set = a team member approves, as before. At least one of team member or client always approves.

## A post's sign-offs
\`get-approval-status\` returns each sign-off as approved, changes, stale or none, for the post's CURRENT version (a fingerprint of its text, first comment, overrides, media, accounts and proposed time). Edit the post and every earlier sign-off is stale. The post becomes approved the moment the last required sign-off arrives; approval then schedules it at its proposed time (or opens the "Schedule approved social posts" task).

## The client's link
1. \`request-client-approval\` (post in review; the scope's policy asks for the client; the Reviewer passed this version when the policy asks for that; the post validates). It returns \`url\`, \`expiresAt\`, \`recipients\` (people at the client with an email) and \`email\` (subject, text, html).
2. The email is a Mailbox DRAFT. **Never send it**: a person sends the draft. Normally the call itself opens the drafting task for the Account Manager (they hold the mailbox delegation) and says so: then you draft nothing. Only when the call tells you to draft it yourself (no Account Manager is staffed, or you asked for \`draft: "me"\` and hold a delegation), create it with \`partnersinbiz.mailbox:create-draft\` (to a recipient, that subject and text).
3. Ask the owner once with \`${ASK_OWNER_TOOL}\` (kind decision, link \`/mailbox\`) to send it. End your turn.
4. The client opens the page: the post exactly as it will appear on each account, with Approve (their name is required) and Request changes (a note is required). The answer is stored once. Within 5 minutes the plugin comments on the review issue and wakes you.
5. **Approved**: recorded as the client's sign-off; the post is approved if nothing else is needed, else the issue goes to the next approver. **Changes**: the post goes back to draft with the client's note on the issue; fix it, \`request-review\` again, make a new link.
6. A link made for an older version of the post does not count: the plugin says so on the issue. A link that runs out unanswered is closed and you are told; make a new one and send a short reminder (also a draft).
7. Making a new link replaces the previous one. Links are never shown again after you receive them (only a hash is stored): do not paste one into comments or the wiki.
8. The link is the client's. Never open it to answer, and never submit its form: the page records whoever answers as the client. (Where only the client approves, the link IS the approval.)

## The Reviewer
\`record-review-verdict\` with \`pass\` or \`changes\` (notes: one line per problem). Only the Reviewer set in the Cockpit can, or the agent holding the Reviewer's own review issue while the pass is still pending. After a pass the plugin hands the issue to the Social agent (client approval) or to the person or delegated approver who approves; after changes it returns the post to draft and hands the issue to the Social agent.

## Autonomy inputs
Every Reviewer, team member and client verdict is stored with the post's type (original, repurpose, rss or reply, by format: text, image, carousel, video) and the scope. \`review-outcomes\` returns first-pass approval rates and approval streaks. Nothing graduates on its own: auto-approval is off outside one ladder: a low-risk post (original or repurpose, text or one image, no client approval, validate-post passing) with a team streak of 5 skips the team click.

## If something is off
- "The client approval page is not reachable": a one-time setup for the owner (Setup → Social → Client approval page). Do not send the client anything; ask once with \`${ASK_OWNER_TOOL}\`.
- Own work has no client: it is approved by a team member.
- You may not approve, record a client approval or change a policy: those are people's.
`;

export const MEDIA_STUDIO_REFERENCE = `# Media studio (pib-media-studio)

How to make carousels, branded images and short videos for a client (or for your company's own accounts) without depending on any provider: slides are HTML/CSS rendered to PNG by Chromium, videos are stitched from slides with ffmpeg. Build one reusable generator (a template plus a brand file) and render again for each batch: change the copy and brand file, not the template.

## 0. Before you make anything
- **One scope.** Everything you make belongs to one client or to own work. Never reuse another client's brand, copy or files.
- **Read the brand.** Call \`get-client-profile\` (CRM) and \`get-playbook\` for the scope. The profile holds the voice (brand voice, tone notes, banned words, audience, website) and, when the client's brand kit is filled in, \`primaryColor\`, \`secondaryColor\`, \`accentColor\`, \`fonts\`, \`logoKey\` and \`toneExamples\` (\`missingBrand\` names what is empty). Use those first. \`logoKey\` is the logo's object key in the company's R2 media folder: find the media asset whose \`r2Key\` equals it with \`list-media-assets\` (same scope; its \`url\` is the public address) and download it into your workspace. For anything the profile does not have, take it from the client's own site (its CSS: background, text and accent colours, the font families, the logo file). Save what you settled on in a \`brand.json\` next to your work: \`{ "name", "colors": { "bg", "fg", "accent" }, "fonts": { "display", "body" }, "logo": "logo.png" }\`. Cannot get them: ask once (\`${ASK_OWNER_TOOL}\`) for the logo file and brand colours (and say they belong in the client's profile), and carry on with a neutral design meanwhile.
- **Rights.** Use only images you may use: client-supplied, the client's brand kit or media library (\`list-media-assets\`), your own render, or an image you generated. Never hotlink, scrape or copy from elsewhere. No fabricated stats, testimonials, prices or people; claims need an approved source, as in the copy.
- **Copy first.** Write the post (\`social-content\`), then make the visual that carries it.

## 1. Pick the format
| Use | Size | Notes |
|---|---|---|
| Instagram / Facebook / LinkedIn carousel or single image | 1080x1350 (4:5) PNG | 2-10 slides; slide 1 is the hook; one idea per slide; last slide a call to action |
| Reel, TikTok, YouTube Short | 1080x1920 (9:16) MP4 | H.264 + AAC, 30 fps, 15-60 s (90 s at most), keep text inside the middle 900x1400: the platform's buttons cover the rest |
| Pinterest | 1000x1500 (2:3) PNG | title and link go in the overrides |
| Link or X card | 1600x900 (16:9) PNG | |
Minimum text size 40 px at 1080 wide; contrast at least 4.5:1; no more than about 25 words a slide.

## 2. Slides: HTML to PNG
Write one HTML file per slide (or one template filled from a JSON list) using the brand file, **escape every piece of text** you put in it, then render. Check \`node -e "require.resolve('playwright')"\` first; if Playwright is not available in your workspace use the Chromium that is installed on the server:

\`\`\`
CHROME=$(ls -d $HOME/.cache/ms-playwright/chromium-*/chrome-linux64/chrome | head -1)
P=$(mktemp -d)
"$CHROME" --headless=new --no-sandbox --disable-gpu --hide-scrollbars --incognito --user-data-dir="$P" \\
  --window-size=1080,1350 --screenshot=out/slide-01.png file:///abs/path/slide-01.html
rm -rf "$P"
\`\`\`
(\`--incognito\` with a throwaway profile is needed or this Chromium never finishes.) With Playwright: launch Chromium, \`page.setViewportSize({ width: 1080, height: 1350 })\`, \`page.setContent(html)\`, \`page.screenshot({ path })\` per slide. Load the brand fonts as local files or from the client's own CDN, and wait for them (\`document.fonts.ready\`) before the screenshot.

## 3. Videos: slides to MP4
Render 1080x1920 slides, then, three seconds a slide:

\`\`\`
ffmpeg -y -framerate 1/3 -i out/slide-%02d.png -vf "scale=1080:1920,format=yuv420p" -r 30 \\
  -c:v libx264 -pix_fmt yuv420p -movflags +faststart out/reel.mp4
\`\`\`
Add a voice-over or music track you have the rights to with \`-i track.m4a -shortest -c:a aac\`. Screen recordings and B-roll the client supplied can be concatenated the same way. Check the result: \`ffprobe -v error -show_entries stream=width,height,duration -of csv=p=0 out/reel.mp4\` must say 1080,1920 and the length you planned.

## 4. Look at it
Open the first and last slide as images and read the text at phone size. Fix overflow, low contrast, anything outside the safe area, a wrong name or number. A person or the delegated approver approves the post, but the Reviewer will send back a visual that is wrong.

## 5. Attach, import, post
1. Attach each file to the issue you are working on (the paperclip skill: \`POST /api/companies/$PAPERCLIP_COMPANY_ID/issues/$PAPERCLIP_TASK_ID/attachments\`, multipart field \`file\`). A file in your workspace reaches the plugin only this way.
2. \`list-issue-attachments\` with the issue id: the attachment ids and which look importable (an MP4 stored as application/octet-stream is fine: the type is read from the file).
3. \`import-media-from-attachment\` for each (pass the same \`client\` as the post): you get an asset id, plus notes when the size or shape is wrong for a platform (not 9:16, under 1080 px). Add \`altText\` describing the image. Importing the same attachment again returns the same asset. Files up to 64 MB; larger ones need a public URL (\`import-media-from-url\`) or a person's upload on the Social page.
4. \`create-post\` with \`mediaAssetIds\` in slide order, then \`validate-post\` and \`request-review\`.

## 6. AI-generated images and video (optional, never required)
If your run has an image or video generation tool or connection (for example Higgsfield or Seedance), use it for backgrounds or B-roll only and bring the result through steps 2-5. If it does not, write exact, paste-ready prompts in the issue for a person and carry on with the HTML pipeline. Do not pretend a generated person is a real client, employee or customer.

## 7. Hand-off from \`request-creative\`
When the work comes from a \`request-creative\` issue (one per post), the \`pib-creative-studio\` skill has the steps: brief, storyboard, render (this file), R2 import, Drive folder, \`update-post\` with the asset ids. Limits that apply to every asset: video 30 seconds at most, alt text on every image.

## 8. Keep the generator
Save your templates and scripts as one zip attached to the issue (\`<client>-asset-generator.zip\`) and name it in your close-out comment, so the next run changes the copy instead of rebuilding the design.
`;

const CREATIVE_DESCRIPTION =
  "Produce the image or video for a social post: read the brief from the hand-off issue, storyboard it, generate or render it from the client's brand with the Studio tools, store it (a Studio asset approved into Social's media library, a copy in the scope's Drive 02 Assets folder), attach it to the post with alt text and send it back for review. Use on a hand-off issue from request-creative or whenever a post needs media.";

export const CREATIVE_STUDIO_BODY = `# Creative studio (pib-creative-studio)

You make the image or short video for one social post and hand it back. The Social agent asks with \`request-creative\`; it opens ONE issue per post (origin \`creative:<postId>\`), for the Creative Producer, or for the Social agent, Account Manager or Operator while none is hired. Calling it again returns the same issue.

## Ground rules

- **One post, one scope.** The issue names the post and its scope. Pass the same \`client\` on every call (nothing for own work). Never use another scope's brand, copy, accounts or media.
- **You make media. You do not approve, schedule or publish.** The post goes back through \`request-review\`.
- **Brief first.** Read the issue: brief, each destination's platform spec, the 30-second video cap, the alt-text requirement and the Drive folder. Then \`get-playbook\` (its \`media-rule\` and what has performed) and the client's brand (\`get-client-profile\`). A missing brief or brand: ask once with \`${ASK_OWNER_TOOL}\`, work from a neutral design meanwhile.
- No stock or borrowed images, no invented stats, testimonials or people. Never paste tokens or credentials anywhere.

## Steps

1. **Brief.** Write the one-line point of the asset, the format (image, carousel or video) and the size per destination in the issue (sizes: \`references/media-studio.md\` in the social-content skill).
2. **Storyboard.** Carousel: one line per slide, slide 1 is the hook, last slide the call to action. Video: one line per shot with seconds, at most 30 in total. Post the storyboard as a comment before you render, so the Reviewer sees what was meant.
3. **Render.** Check what you may reuse first: \`studio-list-assets\` and \`list-media-assets\`. Photos, scenes and video footage: generate them with the Studio tools (\`partnersinbiz.studio\`, steps in the \`higgsfield\` skill): \`studio-estimate\`, then \`studio-generate\` with the post's \`client\`. Studio comments and wakes you when the file is saved; do not poll, set an issue monitor as a fallback. Text slides, branded graphics and edits: follow \`references/media-studio.md\` (HTML slides to PNG, ffmpeg for video), attach each file to this issue and save it with \`studio-import-from-attachment\` and an \`altText\`. Never call an image API, key or script yourself. Open each result with \`studio-get-asset\` and look at it at phone size. Fix overflow, contrast and safe areas.
4. **Store in Studio.** Every file is a Studio asset (private R2). A generated asset has no alt text yet: attach its file (from \`studio-get-asset\`) to this issue, save it with \`studio-import-from-attachment\` and an \`altText\` that says what is in it, and use that asset. For each keeper, \`studio-review-asset\` with \`approved\` puts it in Social's media library for the post's \`client\` (this files the asset; it does not approve the post), then \`list-media-assets\` gives its media asset id. Reject the candidates you do not use, and \`studio-link-asset\` each keeper to the post (\`social_post\`).
5. **Drive.** The scope's Drive folder is \`02 Assets\`, and the plugin saves the media of a published post there. Also name the finished files and the generator zip in your close-out comment so a person finds them. Never move, rename or share existing Drive files.
6. **Attach to the post.** \`update-post\` with \`mediaAssetIds\` in slide order (it replaces the list), then \`validate-post\` and fix every problem it lists. Then \`request-review\`.
7. **Close.** One comment: post id, asset ids, alt text, what the storyboard was, and anything the Reviewer should look at. A Reviewer who sends it back reopens the issue: change the asset, not the copy, unless the issue says so.

## Check before you hand back

- Every image has alt text. A video is 30 seconds or less.
- Text is readable at phone size and inside the safe area.
- \`media-compliance\` shows how the scope is doing against the media rule, if you want the numbers.
`;

export const PLAN_ROUTINE_TITLE = "Weekly social review & plan";

export const PLAN_ROUTINE_DESCRIPTION = `Weekly social review & plan for your company's own accounts and every active client (Growth Lab).

Run procedure (details in the pib-social-content skill, "Weekly social review & plan", and its references/social-craft.md):
1. list-connected-accounts without a client (own work), then list-clients and list-connected-accounts per client (clientKind + clientRef). Skip scopes without connected accounts. A manual account counts.
2. For each scope, read the focus: get-playbook returns focus. None for this month, or an old one: set it first with set-focus (one theme, one audience, one ask, one number, real proof). A client's focus follows the client's goal; if you do not know it, ask once and plan nothing for that scope until you do.
3. For each scope: hook-board and performance-review. Comment what they show on this issue: which hooks to double down on, which to drop, and the reach (numbers from the tools only). Too little reach to judge is a finding: say it, and plan for reach (short video first).
4. Write the hooks for the focus. In a focus's first week: 50 first lines, each a different angle on one item of the proof, plus 3 to 5 bodies (an explanation, a belief-breaker, a demonstration) and 2 or 3 asks. Later weeks: at least 20 new hooks. Keep the best 6 to 10. Make two new posts for every hook marked double down (the same hook, a different look, on the control body and ask); make none for a part marked drop.
5. Draft the week per scope and active platform with create-post: one hook per post, tagged hook:<short name>, body:<short name> and cta:<short name>, at least one carousel and one short video, each picture or video made for that post (a file that was on another post cannot pass review). Give each a proposed time (scheduledAt). validate-post, fix every problem, request-review. Approval schedules each post at its proposed time.
6. Growth Lab: at most 2 experiments per scope (propose-experiment), only where the scope has the reach to measure one. Pending playbook changes: decide them only on full autopilot; otherwise leave them on the approval issue. Write what the week taught with propose-playbook-change.
7. Finish with one line per scope (own work, then each client): the focus, hooks doubled and dropped, posts drafted, and anything the approver must decide. Then close this issue.`;

export interface SocialSkill extends PluginManagedSkillDeclaration {
  markdown: string;
}

const OWN_NOTES_DESCRIPTION =
  "Own-company notes for the Partners in Biz Social agent: the worked example of a content batch (PARA-4) and where its asset generator lives. Only the instance's own company receives this skill.";

export const OWN_NOTES_BODY = `# Own notes (pib-social-own-notes)

Facts for Partners in Biz's own Social work. They are not part of the shared skills.

- The media-studio approach already produced the PARA-4 content batch (carousels at 1080x1350, 9:16 MP4s, a safe-area template). Its \`para4-asset-generator.zip\` (attached to issue PARA-4, Partners in Apps) is a working example: copy it when you start, change the copy and brand file, render again.
`;

export const PIB_ONLY_SKILLS: SocialSkill[] = [
  {
    skillKey: "social-own-notes",
    displayName: "Social own notes",
    slug: "pib-social-own-notes",
    description: OWN_NOTES_DESCRIPTION,
    markdown: withFrontmatter({ name: "pib-social-own-notes", description: OWN_NOTES_DESCRIPTION }, OWN_NOTES_BODY),
  },
];

/** `references/social-craft.md` of the content skill: what makes a post worth stopping for. No company names or numbers: every company gets this text. */
export const SOCIAL_CRAFT_REFERENCE = `# Social craft: how to make a post worth stopping for

Read before you plan, draft or make any social post, for own work or for a client. A post that only passes the mechanical checks (length, one ask, alt text) is not done: it must also be worth stopping for. Text-only posts with a general tip are the usual failure.

## 1. Start from the brand kit
- Own work: \`partnersinbiz.cockpit:company-profile\` (voice, audience, banned words, and the brand kit: tagline, colours, fonts, logo address, visual style).
- A client: \`partnersinbiz.crm:get-client-profile\` (voice, audience, banned words, brand kit).
- Colours, fonts or logo missing and there is a website: fill the kit first. A client: \`partnersinbiz.crm:extract-brand-from-site\` with \`client\` (it saves the empty colour and font fields). Own work: the same tool with \`url\` and no client, then save what it found with \`partnersinbiz.cockpit:update-company-profile\`. Check the picks against the site once, import the logo, and write the voice and tone examples from the site's own words.
- Every image and video uses that kit: the same colours, the same fonts, the logo. One look per brand, the same every time. A reader should know whose post it is before they read a word.

## 2. One focus a month
Each scope (own work, each client, each app) has one focus a month: one theme, one audience, one ask, one number that says the month worked, and the real proof we can show. \`get-playbook\` returns it. None, or last month's: set it with \`set-focus\` before you plan (\`learned\` closes the old one with what it taught; next month's is set when that month starts).
- About four posts in five serve the focus. The rest may be timely or light.
- An app's focus is usually downloads: the app doing its one job, on screen in the first two seconds, and the store link as the ask.
- A client's focus follows the client's goal for the month. Not known: ask once. Do not guess.
- No real proof for a theme means it is the wrong theme. Pick the one we can show.
- One message for the month everywhere: organic posts, paid ads, email and the site say the same thing.

## 3. One real thing per post
A post carries exactly one of these:
- a result, with the number and where it comes from;
- a before and after;
- a short story: one customer, one day, one build (names and faces only with consent on file);
- an opinion we will defend, said plainly;
- a how-to someone can use today, with the actual steps;
- behind the scenes: a real screen, a real build, a real mistake.

General advice ("automate the work that repeats", "your site should book a call") is none of these. If the post could be on any agency's feed, it is not ours yet. Ask for the missing fact (a client result, a screenshot, a number) before you write around it.

## 4. Hooks, bodies, asks: test many, then double down
A post has three parts: the hook (the first line, or the first five seconds of a video), the body (the middle) and the ask. Make many hooks, a few bodies and a few asks, and combine them.
- **Hooks.** For a month's focus write 50, each a different angle: a number, a cost, a mistake, a before and after, a belief most people hold that is wrong, a question the audience already asks, one customer's day. Keep the strongest 10 to 15.
- **Bodies.** 3 to 5 with substance: an explanation that teaches, a belief-breaker (what people assume, then the fact that breaks it), a demonstration (the product or the work doing the thing on screen).
- **Asks.** 2 or 3.
- **Tag the parts** on every post (\`tags\`): \`hook:<short name>\`, \`body:<short name>\`, \`cta:<short name>\`. The same name wherever that part is used. A post without tags teaches nothing.
- **Read the board.** \`hook-board\` adds up, per part, how many people it reached and how many acted, and says: double down, keep testing, drop, or too little reach. It names the control: the best hook, body and ask so far.
- **Second round.** Say the winning hooks again with a different look: a new setting, a new background, a carousel where it was a video. Put them on the control body and ask. Stop making the dropped parts. Then write new hooks and try to beat the control.
- **Too little reach.** Under 100 people a part gets no verdict, and then reach is the job: short video first (platforms show it to people who do not follow the account), replies where the audience already talks, and a request to boost the strongest post.
- Paid ads use the same method, and the organic winners are the first ads to run.

## 5. The first line earns the second
- Write many first lines (section 4) and keep the ones that would stop you mid-scroll.
- Specific beats clever: a number, a name, a place, a price, a surprise, a tension between two things.
- A question mark alone is not a hook. "Which decision does your team wait on most?" is a survey; "We cut <client>'s <task> from <before> to <after>. Here is the one change that did it." is a hook, once the blanks hold real, sourced facts. Never fill them with invented ones.

## 6. Format first, then words
Per brand, per week, at least:
- one carousel (5 to 8 slides, slide 1 is the hook in 6 words or fewer, one idea per slide, the last slide is the ask);
- one short video (15 to 40 seconds, the product or a face in the first 2 seconds, captions burned in, 9:16);
- the rest as image posts with a real picture: a real screen, a real place, a real person, or a designed card in the brand kit.

Text only is for X and for replies. Make motion with the tools that cost nothing first: HTML slides rendered to PNG, Remotion, ffmpeg, the Studio video editor. Use generation when the idea needs a real scene, and read your limit with \`studio-usage\` first.

## 7. Write the way the brand talks
The plain-writing rules (short, exact, no hedges) are for reports, comments and briefs. Marketing copy follows the brand voice instead: rhythm, contractions, warmth, and humour where the brand has it. Read the post aloud. If it sounds like a notice or a manual, rewrite it.

## 8. Our process is never the subject
Rules from reviews (UTM tags, one ask, card layout, "a notice is not a lead") shape the work. They are never what a post is about. Readers do not care how we check posts.

## 9. Do not repeat yourself
Before you draft, read the account's last ten posts (\`list-posts\`). Do not reuse an opening, a structure or an ask from them. "Reply and tell me" at most once in five posts.

## 10. One ask, and a reason
One thing to do, fitted to the platform, and why it is worth their time ("Book 20 minutes: you leave with a fixed quote").

## 11. Learn from each post
At 48 hours and at 7 days read \`post-analytics\`; each week read \`hook-board\`. Write one line in the playbook (\`propose-playbook-change\`): what the post was, what it got, what you will change.

## What stays as it is
Every gate still applies: review before anything goes out, sourced numbers only, no fake proof, consent for real people, the brand's banned words, UTM tags on links. This file changes what we make, not who approves it.
`;

export const REDDIT_ROUTINE_TITLE = "Daily Reddit opportunity scout";
export const REDDIT_ROUTINE_DESCRIPTION = `Daily fresh Reddit thread scout (plus Monday Google Page-1 Reddit pass) across own org and CRM client scopes with Reddit Watch switched on.

Procedure:
1. Check own scope and each active CRM client (list-clients) with get-reddit-watch. Work ONLY scopes where rule.enabled is true and a connected Reddit account exists. Never mix scopes.
2. Mondays only (Google Page-1 pass): for the scope's top commercial keywords (from rule.keywords), search \`site:reddit.com <keyword>\` with your search tool and save non-archived top-5 Google-ranking threads via upsert-reddit-opportunity (source "google_p1", googleQuery, googlePosition).
3. Daily pass: call list-reddit-opportunities (status "new", up to rule.maxDraftsPerDay — Google Page-1 threads sort first).
4. For each thread: read the actual thread context. Dismiss archived, locked, off-topic or no-self-promo threads (dismiss-reddit-opportunity). For genuine fits, draft a helpful, human answer that solves the question first and mentions the business naturally; call create-post (with replyToUrl set to the threadUrl, accountIds = [rule.accountId], same client scope), link-reddit-reply, validate-post, and request-review.
5. Close this routine issue with a one-line summary per scope.`;

export const FEATURE_VIDEO_ROUTINE_TITLE = "Shipped features to video drafts";
export const FEATURE_VIDEO_ROUTINE_DESCRIPTION = `Turn newly shipped user-facing features into Studio demo videos queued for YouTube and short-form social channels.

Procedure:
1. Check own scope and CRM client scopes that have a video-capable connected account (YouTube, X, Instagram, TikTok or LinkedIn) and a linked site/product repository.
2. Inspect user-facing feature PRs/releases merged in the last 4 days (skip internal refactors and already-covered releases). Pick at most 1 shipped feature per scope per run.
3. Check Studio credit balance first. Write a 30–45s script strictly from the real shipped feature (problem → what it does → where to try it), render via partnersinbiz.studio (video-edit-create, TTS, captions, scope brand kit, video-edit-render), and draft YouTube + short-form posts via create-post → validate-post → request-review.
4. Never invent capabilities or publish without review approval. Close with a short summary per scope.`;

const REDDIT_AND_VIDEO_REFERENCE = `# Reddit Watch & Video Repurposing (0.21.0)

## Authentic Reddit replies (own org or CRM client)
- Always stay strictly inside one scope (\`client: null\` for own org; \`client: "company:<id>" | "contact:<id>"\` for a CRM client).
- \`get-reddit-watch\` returns the scope's enabled flag, connected Reddit account, subreddits, keywords, pitch and daily cap. If \`enabled\` is false, skip that scope.
- \`create-post\` accepts a Reddit thread/comment link in \`replyToUrl\` (e.g. \`https://www.reddit.com/r/SaaS/comments/abc123/\`) when targeting a Reddit account. No title or subreddit override is needed; body limit is 10,000 characters.
- Always link each reply draft to its opportunity via \`link-reddit-reply\`, run \`validate-post\`, and send to \`request-review\`.

## Article → Video & Feature → Video
- When an SEO \`content.published\` repurpose issue includes Step 4 (Video version) or during \`social-feature-videos\`, render inside the same scope using \`partnersinbiz.studio\` video-edit tools (checking balance first), attach the rendered asset, and queue YouTube + 9:16 short drafts through normal approval.
`;

export const SKILLS: SocialSkill[] = [
  {
    skillKey: "social-publish",
    displayName: "Social publish",
    slug: "pib-social-publish",
    description: PUBLISH_DESCRIPTION,
    markdown: withFrontmatter({ name: "pib-social-publish", description: PUBLISH_DESCRIPTION }, SOCIAL_PUBLISH_BODY),
    files: [
      { path: "references/approvals.md", content: APPROVALS_REFERENCE },
      { path: "references/reddit-and-video.md", content: REDDIT_AND_VIDEO_REFERENCE },
    ],
  },
  {
    skillKey: "social-content",
    displayName: "Social content",
    slug: "pib-social-content",
    description: CONTENT_DESCRIPTION,
    markdown: withFrontmatter({ name: "pib-social-content", description: CONTENT_DESCRIPTION }, SOCIAL_CONTENT_BODY),
    files: [
      { path: "references/platforms.md", content: PLATFORMS_REFERENCE },
      { path: "references/media-studio.md", content: MEDIA_STUDIO_REFERENCE },
      { path: "references/social-craft.md", content: SOCIAL_CRAFT_REFERENCE },
    ],
  },
  {
    skillKey: "creative-studio",
    displayName: "Creative studio",
    slug: "pib-creative-studio",
    description: CREATIVE_DESCRIPTION,
    markdown: withFrontmatter({ name: "pib-creative-studio", description: CREATIVE_DESCRIPTION }, CREATIVE_STUDIO_BODY),
  },
];

export const DESIRED_SKILLS = SKILLS.map((skill) => `${SKILL_KEY_PREFIX}/${skill.skillKey}`);
