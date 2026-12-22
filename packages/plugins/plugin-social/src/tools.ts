import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { growthToolDeclarations, type GrowthDeclarationOptions } from "@partnersinbiz/pib-plugin-kit";
import { ALL_PLATFORMS, OVERRIDE_FIELDS, POST_STATUSES } from "./platforms.js";

/** Gateway budget of store-rendered-asset (PAR-10249): above its 20 s Drive ack (asset-path.ts). */
export const STORE_RENDERED_ASSET_TOOL_TIMEOUT_MS = 25_000;

/** Every param has a short, exact description, and an enum where the values are fixed. */
const text = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const ids = (description: string): JsonSchema => ({ type: "array", items: { type: "string" }, description });
const choice = (values: readonly string[], description: string): JsonSchema => ({ type: "string", enum: [...values], description });

const POST_ID = text("Post id (from create-post, list-posts or the issue)");
const ACCOUNT_ID = text("Account id (from list-connected-accounts)");
const FEED_ID = text("Feed id (from list-rss-feeds)");
const ITEM_ID = text("Inbox item id (from list-inbox or the reply issue)");
const ISO_TIME = "ISO date-time with offset, e.g. 2026-10-05T07:30:00+02:00";

/** Which override fields each platform takes, for the description. */
const FIELDS_BY_PLATFORM = ALL_PLATFORMS.map((p) => `${p}: ${OVERRIDE_FIELDS[p].join("/")}`).join("; ");

/**
 * The per-platform override schema, defined once and shared by create-post
 * and update-post: one entry schema for every platform key (the service
 * refuses unknown platforms and fields a platform does not take).
 */
export const OVERRIDE_ENTRY: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: text("Post text for this platform instead of the main body"),
    title: text("Title (YouTube, TikTok, Pinterest, Reddit, Dribbble)"),
    link: text("https:// link: link card or pin destination"),
    privacy: text("youtube: private|unlisted|public; tiktok: SELF_ONLY|MUTUAL_FOLLOW_FRIENDS|FOLLOWER_OF_CREATOR|PUBLIC_TO_EVERYONE; mastodon: public|unlisted|private"),
    subreddit: text("Reddit subreddit name, e.g. smallbusiness"),
    boardId: text("Pinterest board id"),
  },
};

export const OVERRIDES: JsonSchema = {
  type: "object",
  description: `Per-platform overrides keyed by platform (${ALL_PLATFORMS.join(", ")}). Fields per platform: ${FIELDS_BY_PLATFORM}. Anything not overridden uses the main body.`,
  additionalProperties: OVERRIDE_ENTRY,
};

/**
 * Scope params: own work (no client) or one CRM client. Pass either
 * `client: "company:<id>"` / `"contact:<id>"`, or `clientKind` + `clientRef`.
 */
const scope: Record<string, JsonSchema> = {
  client: text('The client this is for: "company:<id>" or "contact:<id>" (the `client` value from list-clients). Omit for PiB\'s own work.'),
  clientKind: choice(["company", "contact"], "With clientRef: the kind of CRM record (default company). Prefer client."),
  clientRef: text("CRM company or contact id (from list-clients), with clientKind. Prefer client."),
};

const OWN = " Omit the client for PiB's own work; pass client for a client. Never mix clients.";
/** Agent posts that name a CRM client company must be filed under that client (or say they name it on purpose). */
const onPurpose: JsonSchema = {
  type: "boolean",
  description: "true only if the post names a CRM client on purpose but is not that client's post (a case study of your own work).",
};

/** Growth Lab tag on a post. */
const experimentTag: Record<string, JsonSchema> = {
  experimentId: text("Growth Lab experiment id. Empty string clears the tag."),
  arm: choice(["control", "variant"], "control (current) or variant (change)."),
};

const post: Record<string, JsonSchema> = {
  accountIds: ids("Destination account ids (list-connected-accounts)."),
  mediaAssetIds: ids("Media asset ids (list-media-assets). Order = carousel order."),
  firstComment: text("Posted as first comment (or reply on X), where platform allows."),
  replyToUrl: text("X post link to reply to (x.com/<handle>/status/<id>; not m.twitter.com). X only. \"\" clears."),
  quoteUrl: text("X post link to quote. X only; not with replyToUrl. \"\" clears."),
  note: text("Internal note, e.g. \"HOLD until PAR-1\"; never published. Max 500. \"\" clears."),
  scheduledAt: text(`Publish time, ${ISO_TIME}. Used when the post is approved.`),
  overrides: OVERRIDES,
  tags: {
    type: "array",
    items: { type: "string" },
    description: "Post tags (text-native exempts media). Max 10.",
  },
};

/** Growth Lab experiment statuses (list-experiments filter). */
export const EXPERIMENT_STATUSES = ["proposed", "running", "measured", "rejected", "abandoned"] as const;

function schema(required: string[], properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", required, properties, additionalProperties: false };
}

/** Growth Lab tools come from the kit; Social keeps its post wording and the older client params. */
export const GROWTH_TOOL_KINDS: GrowthDeclarationOptions["kinds"] = ["own", "client"];
export const GROWTH_TOOL_DESCRIPTIONS: GrowthDeclarationOptions["descriptions"] = {
  "performance-review": `Growth Lab review of one scope: top and bottom 5 posts by 7-day engagement lift (vs the account's trailing 30-day median) with their features, median lift per feature value, running and proposed experiments, pending playbook changes, and hypothesis types ranked by UCB (untried first).${OWN}`,
  "get-playbook": `The scope's playbook (markdown rules to follow when planning posts: rules, what to avoid, constraints such as brand voice and the booking link), its version, recent versions and pending changes. Created on first use.${OWN}`,
  "list-experiments": `Growth Lab experiments of one scope with arms, tagged/published/scored post counts per arm, verdicts and the scoreboard.${OWN}`,
  "propose-experiment": `Propose one experiment that changes one variable. At most 3 running and 3 proposed per scope. Safe autopilot: a person approves it from the weekly approval issue; full: it starts at once. Then tag posts with experimentId + arm.${OWN}`,
};
const GROWTH_TOOL_OPTIONS: GrowthDeclarationOptions = { kinds: GROWTH_TOOL_KINDS, descriptions: GROWTH_TOOL_DESCRIPTIONS };

export const SOCIAL_TOOLS: PluginToolDeclaration[] = [
  {
    name: "list-clients",
    displayName: "List clients",
    description:
      "Return the clients this workspace posts for: CRM companies, then CRM contacts (sole traders). Each has kind, id and client (\"company:<id>\" / \"contact:<id>\"). Pass client to the other tools. PiB's own work needs no client.",
    parametersSchema: schema([], {}),
  },
  {
    name: "list-connected-accounts",
    displayName: "List connected accounts",
    description: `List the social accounts of one scope with platform, handle, status (connected, expiring, needs_reconnect, disabled) and token expiry. \`manual: true\` marks an account with no publishing link: use it like any other, and at the publish time a person posts it by hand from the post page.${OWN}`,
    parametersSchema: schema([], { ...scope, platform: choice(ALL_PLATFORMS, "Only accounts on this platform") }),
  },
  {
    name: "connect-account",
    displayName: "Connect social account",
    description:
      "A person connects accounts (signing in is a one-time grant). Returns the deep link and exact steps to put in one partnersinbiz.cockpit:ask-owner request, and the effect to pass on that ask. Pass the issue you are working on: when the account is connected the plugin comments on it, hands it back to you and wakes you, so do not poll.",
    parametersSchema: schema(["platform"], {
      platform: choice(ALL_PLATFORMS, "Platform to connect"),
      app: choice(["linkedin", "linkedinPages"], 'For LinkedIn: "linkedin" (personal, default) or "linkedinPages" (company pages). Ignored for other platforms.'),
      issueId: text("The issue you are working on (id or identifier). Default: read from your run."),
      ...scope,
    }),
  },
  {
    name: "refresh-account",
    displayName: "Refresh account token",
    description: "Refresh an account's access token now (platforms with refresh tokens or long-lived tokens).",
    parametersSchema: schema(["accountId"], { accountId: ACCOUNT_ID }),
  },
  {
    name: "create-post",
    displayName: "Create post",
    description:
      `Draft one post with destinations (accountIds), media (mediaAssetIds), a proposed time (scheduledAt), firstComment, replyToUrl or quoteUrl (an X reply or quote post), an internal note and per-platform overrides. Accounts and media must belong to the post's client (or all be own work).${OWN} A post that names a CRM client is that client's post: pass its client (list-clients), or it is refused. For a "Repurpose for social" issue pass its handoffKey: the draft is linked to that page and stays in its scope. Tag a Growth Lab experiment arm with experimentId + arm (same client). Then validate-post and request-review.`,
    parametersSchema: schema(["body"], {
      body: text("Main post text (used by every platform without a text override)"),
      ...scope,
      handoffKey: text("Repurpose issue's hand-off key (seo:content:<id>): links the draft to that page"),
      visibility: choice(["org", "personal"], "org (default): a company or client page. personal: a person's own profile, only that person's accounts."),
      namesClientOnPurpose: onPurpose,
      ...post,
      ...experimentTag,
    }),
  },
  {
    name: "create-personal-draft",
    displayName: "Create personal draft",
    description:
      "Draft only: puts a draft in a board user's private My Social queue (the person's own voice; a client's post goes in the client's space with create-post and client, and a draft that names a CRM client is refused unless namesClientOnPurpose); the owner must approve; agents cannot publish, approve or read tokens. Pass targetUserId (the queue owner; agents can create for any user, humans only for themselves), body, mediaAssetIds (personal accounts owned by that user), firstComment, replyToUrl or quoteUrl (an X reply or quote post), an internal note (for example \"HOLD until PAR-1234\"), and per-platform overrides.",
    parametersSchema: schema(["targetUserId", "body"], {
      targetUserId: text("User id whose My Social queue gets the draft"),
      body: text("Main post text"),
      mediaAssetIds: ids("Media asset ids (personal accounts of the target user)"),
      firstComment: text("Posted as the first comment where the platform allows"),
      replyToUrl: post.replyToUrl!,
      quoteUrl: post.quoteUrl!,
      note: post.note!,
      overrides: OVERRIDES,
      namesClientOnPurpose: onPurpose,
    }),
  },
  {
    name: "update-post",
    displayName: "Update post",
    description:
      "Change a draft or in-review post: body, mediaAssetIds (replaces the list), accountIds (adds destinations), firstComment, replyToUrl, quoteUrl, note (\"\" clears each), scheduledAt (\"\" clears it), overrides (replaces them). Leave the client out to keep the post's client; moving it to another client (client \"own\" for own work) only works once it has no accounts or media of the old one. experimentId + arm tag the Growth Lab arm (experimentId \"\" clears it).",
    parametersSchema: schema(["postId"], {
      postId: POST_ID,
      body: text("New main post text"),
      ...scope,
      namesClientOnPurpose: onPurpose,
      ...post,
      ...experimentTag,
    }),
  },
  {
    name: "get-post",
    displayName: "Get post",
    description: "Return a post with its media, overrides, proposed or scheduled time and each destination's status, attempts, link and last error.",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "list-posts",
    displayName: "List posts",
    description: `List the posts of one scope, newest first.${OWN}`,
    parametersSchema: schema([], {
      status: choice(POST_STATUSES, "Only posts in this status (approved = approved but not scheduled yet)"),
      ...scope,
      limit: int("Most posts to return, 1–1000 (default 50)"),
    }),
  },
  {
    name: "validate-post",
    displayName: "Validate post",
    description: "Check a post against every destination's platform rules (length, media, subreddit, board, account connected). Returns the problems to fix, and warnings (an account outside the scope's default set, a personal account on an org post, a web address in the Instagram caption): warnings never block, but a warned post is not auto-approved, so check them.",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "set-default-destinations",
    displayName: "Set default destinations",
    description: `Save the accounts this scope's posts normally go to (org accounts of this scope only; never a personal account). validate-post then warns, without blocking, when a post names any other account. An empty list clears the set. Returns the saved set.${OWN}`,
    parametersSchema: schema(["accountIds"], { ...scope, accountIds: ids("Account ids (from list-connected-accounts)") }),
  },
  {
    name: "attach-destination",
    displayName: "Attach destination",
    description: "Add an account as a destination of a post. The account must belong to the post's client (or both be own work). An org post cannot target a personal account.",
    parametersSchema: schema(["postId", "accountId"], { postId: POST_ID, accountId: ACCOUNT_ID }),
  },
  {
    name: "detach-destination",
    displayName: "Detach destination",
    description: "Remove a pending or failed destination from a post. Removing the last one from a scheduled or approved post puts it back to draft. A copy that waits to be posted by hand is not removed: use skip-destination. A delegated approver may use this on another creator's post.",
    parametersSchema: schema(["postId", "accountId"], { postId: POST_ID, accountId: ACCOUNT_ID }),
  },
  {
    name: "skip-destination",
    displayName: "Skip destination",
    description:
      "Skip one copy that waits to be posted by hand (`awaiting_manual`) when it will not be posted any more. Nothing is posted; who, when and why stay on the copy, and the post settles without it: published when its other copies are published, approved and archived when every copy was skipped. A person can still mark a skipped copy as posted. Never on a personal post.",
    parametersSchema: schema(["postId", "destinationId", "reason"], {
      postId: POST_ID,
      destinationId: { type: "string", description: "The id of the destination on that post (from get-post)" },
      reason: { type: "string", description: "Why this copy will not be posted (3 to 500 characters)" },
    }),
  },
  {
    name: "request-review",
    displayName: "Request review",
    description:
      "Send a draft for approval. Who approves is the scope's policy (get-approval-policy): by default a person (the Reviewer checks first when the Cockpit has one); for a client it can be the client, on a link (request-client-approval). A personal draft waits only for its owner: no Reviewer, no review issue. Approval schedules the post at its proposed time. Editing a post after a sign-off makes that sign-off stale. The result has reviewIssueId; a warning means a review issue should have opened and did not, so nobody has been asked to check the post.",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "get-approval-policy",
    displayName: "Get approval policy",
    description: `Who approves posts in one scope: whether the Reviewer's pass, a team member's approval and/or the client's approval are needed, and how long a client link stays open. \`delegate\` names the agent a person chose as the scope's delegated approver (null: none), and \`delegate.active\` says whether it may act now (\`inactiveReason\` says why not). Read it before you promise anyone a timeline. Only a person sets the policy or the delegate; you cannot.${OWN}`,
    parametersSchema: schema([], { ...scope }),
  },
  {
    name: "get-approval-status",
    displayName: "Get approval status",
    description: "Where one post's approval stands: the policy, each sign-off for the post's CURRENT version (approved, changes, stale or none), what is still missing, and the client's links (status and answer; never the link itself).",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "request-client-approval",
    displayName: "Request client approval",
    description:
      "Make the client's approval link for a post in review (only when the scope's policy asks for the client). Returns the link, the people at the client with an email, and a ready email text. The link opens a page showing the post exactly as it will appear, with Approve and Request changes. Email it ONLY as a Mailbox draft (partnersinbiz.mailbox:create-draft): never send it yourself. Editing the post afterwards voids the link. The plugin comments on the review issue and wakes you when the client answers.",
    parametersSchema: schema(["postId"], {
      postId: POST_ID,
      recipientEmail: text("The client's email the link is meant for (kept on the record). Default: none."),
      draft: choice(["me", "account-manager"], "Who drafts the Mailbox email. Leave it out: the plugin opens a drafting task for the Account Manager (who holds a mailbox delegation) when the company has one, otherwise you draft it. me: you create the Mailbox draft yourself (only if you hold a delegation). account-manager: always open the task for the Account Manager (or the Operator or owner when none is staffed)."),
    }),
  },
  {
    name: "record-review-verdict",
    displayName: "Record review verdict",
    description:
      "Reviewer only. pass: ready to approve (media required if playbook enforces; returned refused with blockers if missing). changes: send it back to draft with notes. A pass is a check, not an approval. The plugin hands the review issue on.",
    parametersSchema: schema(["postId", "verdict"], {
      postId: POST_ID,
      verdict: choice(["pass", "changes"], "pass: ready to approve. changes: send it back to draft."),
      notes: text("changes: what to fix. pass: optional remarks."),
      toneScore: { type: "number", minimum: 0, maximum: 20, description: "Tone score 0–20 (optional; requires toneReason)." },
      toneReason: text("Why you gave this tone score (optional; required for score)."),
    }),
  },
  {
    name: "approve-post-as-delegate",
    displayName: "Approve post as delegate",
    description:
      "Delegated approver only: the agent a person named for this post's scope (Social page, Approvals, Who approves), or its backup approver for the posts the delegate created. Your yes is the owner's approval. Before you call it, read the post (get-post) and get-approval-status, and check: the Reviewer passed THIS version; the text, media and alt text match the brand and the playbook; facts, prices and dates are right; nothing promises what the client has not agreed; the time is right. Anything wrong: do not approve, return it with return-post-as-delegate and one line per problem. Refused when the post goes to a connected TikTok account (only a person can agree to TikTok's terms), is not in review, personal, yours, created before you were named, the Reviewer's pass is missing, stale, unscored or yours, any stage asked for changes after that pass (a returned post needs a new pass, even unchanged), the scope asks for the client, you are the Reviewer, or anything cannot be read: then a person approves. Approving schedules the post at its proposed time and closes the review issue. Never use set-post-status to approve.",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "return-post-as-delegate",
    displayName: "Return post as delegate",
    description:
      "Delegated approver (or its backup, on the delegate's own posts) only: send a post in review back to draft with notes (required: one line per problem, so the Social agent can fix each). Use it when what you checked in approve-post-as-delegate's list is wrong. The post goes to draft, the review issue is handed back to the Social agent with your notes, and nothing is posted. Same refusals as approve-post-as-delegate (not the delegate, personal post, your own post, you are the Reviewer, the scope asks for the client, anything unreadable): then a person decides.",
    parametersSchema: schema(["postId", "notes"], { postId: POST_ID, notes: text("What has to change, one line per problem (required).") }),
  },
  {
    name: "request-creative",
    displayName: "Request creative",
    description:
      "Ask for an image or video for a draft post (or one in review). Opens ONE hand-off issue per post (origin creative:<postId>) for the Creative Producer, else the Social agent, the Account Manager, the Operator or the owner, with the brief, each destination's platform spec, the 30-second video cap, the alt-text requirement and the scope's Drive folder (02 Assets). Safe to call again: you get the same issue back (a finished one is reopened). Call it when the Reviewer sends the post back for missing or weak media.",
    parametersSchema: schema(["postId"], {
      postId: POST_ID,
      brief: text("What the asset should show and say, in your words: hook, subject, mood, any text on it"),
      format: choice(["image", "video"], "image (default) or video"),
      durationS: int("Video length in seconds, 1-30 (default 30). Longer is refused."),
    }),
  },
  {
    name: "review-outcomes",
    displayName: "Review outcomes",
    description: `First-pass rates, change requests and approval streaks per post type (original, repurpose, rss, reply by format) for each stage (Reviewer, team member, client), for one scope. The autonomy block lists which post types qualify for the low-risk auto-approval ladder (streak of 5); you never approve.${OWN}`,
    parametersSchema: schema([], { ...scope, days: int("Days to look back, 7-365 (default 90)") }),
  },
  {
    name: "media-compliance",
    displayName: "Media compliance",
    description: `Read-only. Of the posts published in the window (excluding the experiment control arm and posts tagged text-native): how many carried media, how many had alt text on every item, which ones did not, and every post that reached approved, scheduled or published with no Reviewer verdict on record.${OWN}`,
    parametersSchema: schema([], { ...scope, days: int("Days to look back, 1-365 (default 28)") }),
  },
  {
    name: "schedule-post",
    displayName: "Schedule post",
    description: "Schedule an approved post that has no time yet. Fails if a destination would certainly fail (see validate-post), and, in a scope that asks for the Reviewer, unless the Reviewer's latest verdict is a pass of this content with no request for changes after it. The publish job checks the same and puts a post that fails it back in draft, unpublished.",
    parametersSchema: schema(["postId", "scheduledAt"], { postId: POST_ID, scheduledAt: text(`Publish time, ${ISO_TIME}; now or earlier publishes within 5 minutes`) }),
  },
  {
    name: "unschedule-post",
    displayName: "Unschedule post",
    description: "Take a scheduled post back to draft so update-post works on it: body, media and accounts stay, the publish time is cleared. A reason is required; who and why are logged on the post's note. Only a scheduled post qualifies. The scope's delegated approver and its backup may unschedule any post there (they still cannot edit it).",
    parametersSchema: schema(["postId", "reason"], { postId: POST_ID, reason: text("Why the post is taken off the schedule") }),
  },
  {
    name: "archive-post",
    displayName: "Archive post",
    description: "Soft-delete a post: it leaves the Cockpit lists and queues and its media is free to reuse. Reversible with unarchive-post. Accepts the full id or the 8-character short id. Archiving twice does nothing. A scheduled post must be unscheduled first; a published post is refused.",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "unarchive-post",
    displayName: "Unarchive post",
    description: "Bring an archived post back to the lists, in the status it had. Accepts the full id or the 8-character short id. Does nothing if the post is not archived.",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "bulk-schedule",
    displayName: "Bulk schedule posts",
    description: "Schedule several approved posts at the same time. Returns one result per post; each is checked as in schedule-post (the Reviewer's pass must still stand).",
    parametersSchema: schema(["postIds", "scheduledAt"], { postIds: ids("Approved post ids"), scheduledAt: text(`Publish time for all of them, ${ISO_TIME}`) }),
  },
  {
    name: "retry-post",
    displayName: "Retry post",
    description: "Retry the failed destinations of a failed or partially published post. Published destinations are never published again. Refused, in a scope that asks for the Reviewer, when its latest pass of this content no longer stands.",
    parametersSchema: schema(["postId"], { postId: POST_ID }),
  },
  {
    name: "set-youtube-visibility",
    displayName: "Set YouTube visibility",
    description: "Change the visibility of one published post's YouTube video, then read it back. Returns the actual visibility and Google's exact error if it refused. Never uploads again. Making it public or unlisted needs the Reviewer's pass where the scope asks for it.",
    parametersSchema: schema(["postId", "visibility"], {
      postId: POST_ID,
      visibility: choice(["public", "unlisted", "private"], "The visibility the video should have"),
      accountId: text("The YouTube account, only when the post is on more than one channel"),
    }),
  },
  {
    name: "create-template",
    displayName: "Create post template",
    description: "Save reusable post copy. Templates are shared by every scope: never put a client's name, offer or claims in one.",
    parametersSchema: schema(["name", "body"], {
      name: text("Template name"),
      body: text("The reusable copy"),
      platform: choice(ALL_PLATFORMS, "Platform it is written for (omit for any)"),
    }),
  },
  {
    name: "list-templates",
    displayName: "List post templates",
    description: "Return the saved post templates (shared by every scope).",
    parametersSchema: schema([], {}),
  },
  {
    name: "list-media-assets",
    displayName: "List media assets",
    description: `Return the media assets of one scope (id, url, kind, size, alt text). Use ids as mediaAssetIds on posts of the same scope.${OWN}`,
    parametersSchema: schema([], { ...scope }),
  },
  {
    name: "create-media-asset",
    displayName: "Create media asset",
    description: `Register an image or video that is already hosted on a public https URL (prefer import-media-from-url so platforms can fetch it from R2).${OWN}`,
    parametersSchema: schema(["url"], {
      url: text("Public https URL of the file"),
      name: text("Display name (default: the file name)"),
      kind: choice(["image", "video"], "Media kind (default: from the file type)"),
      altText: text("What the image or video shows, for screen readers"),
      ...scope,
    }),
  },
  {
    name: "import-media-from-url",
    displayName: "Import media from URL",
    description: `Download a public https image (JPEG, PNG, GIF, WebP) or video (MP4, MOV) up to 512 MB and store it on the R2 media domain. Returns the asset id.${OWN}`,
    parametersSchema: schema(["url"], {
      url: text("Public https URL to download"),
      name: text("Display name (default: the file name)"),
      altText: text("What the image or video shows, for screen readers"),
      ...scope,
    }),
  },
  {
    name: "store-rendered-asset",
    displayName: "Store a rendered image",
    description: `Put an image you rendered (a slide, a branded graphic) on R2, in the scope's Drive "02 Assets" folder, and on a post, in one call. Pass the file as contentBase64 (JPEG, PNG, GIF, WebP, MP4 or MOV; the type is read from its bytes) and an altText that says what it shows (required). With postId the asset is added to that post's media (the post's own client; leave client out). A personal draft you created works too, only while it is a draft: the asset goes in its owner's private media, with no Drive copy (drive is null). Returns the asset id, and reports a Drive or attach failure next to it: the R2 asset and its alt text are kept, so retry only the part that failed.${OWN}`,
    parametersSchema: schema(["contentBase64", "altText"], {
      contentBase64: text("The rendered file, base64 encoded"),
      altText: text("What the image shows, for screen readers"),
      name: text("Display name (default: rendered)"),
      postId: text("Post to add the asset to (optional)"),
      ...scope,
    }),
    // The gateway cuts a tool at 10 s unless it declares more; the Drive ack inside is 20 s (asset-path.ts).
    timeoutMs: STORE_RENDERED_ASSET_TOOL_TIMEOUT_MS,
  },
  {
    name: "list-issue-attachments",
    displayName: "List issue attachments",
    description: "The files attached to an issue (usually the one you are working on): id, name, size and whether it looks like an importable image or video. No links, no bytes. Use it to find the attachment id for import-media-from-attachment. Works on public issues and on the private issue your run is working on; any other private issue answers \"not found\": read the file yourself and pass it to store-rendered-asset.",
    parametersSchema: schema(["issueId"], { issueId: text("Issue id or identifier") }),
  },
  {
    name: "import-media-from-attachment",
    displayName: "Import media from an issue attachment",
    description: `Turn a file you attached to an issue (a carousel slide, a branded image, a short video you made) into a media asset on R2, so a post can use it. Takes the issue id and attachment id; returns the asset id (never a link to private storage). The type is read from the file's bytes (an attachment stored as application/octet-stream is fine); JPEG, PNG, GIF, WebP, MP4 or MOV up to 64 MB. Width, height and video length are read and shape problems reported (not 9:16, under 1080 px). Importing the same attachment again returns the same asset. To use a file from your workspace, attach it to the issue first. Works on public issues and on the private issue your run is working on; any other private issue answers "not found": use store-rendered-asset with the file's bytes.${OWN}`,
    parametersSchema: schema(["issueId", "attachmentId"], {
      issueId: text("The issue the file is attached to"),
      attachmentId: text("Attachment id from list-issue-attachments"),
      name: text("Display name (default: the file name)"),
      altText: text("What the image or video shows, for screen readers"),
      ...scope,
    }),
  },
  {
    name: "create-rss-feed",
    displayName: "Create RSS feed",
    description: `Track an RSS or Atom feed. New items become draft posts (with the given destination accounts, all of the feed's scope) for review.${OWN}`,
    parametersSchema: schema(["url"], {
      url: text("Feed URL (RSS or Atom)"),
      accountIds: ids("Destination account ids for the drafts (organisation accounts of the feed's scope)"),
      accountId: text("One destination account id (older form of accountIds)"),
      ...scope,
    }),
  },
  {
    name: "list-rss-feeds",
    displayName: "List RSS feeds",
    description: `Return the tracked RSS feeds of one scope with their last check and error.${OWN}`,
    parametersSchema: schema([], { ...scope }),
  },
  {
    name: "pause-rss-feed",
    displayName: "Pause RSS feed",
    description: "Stop polling an RSS feed.",
    parametersSchema: schema(["feedId"], { feedId: FEED_ID }),
  },
  {
    name: "resume-rss-feed",
    displayName: "Resume RSS feed",
    description: "Resume polling an RSS feed.",
    parametersSchema: schema(["feedId"], { feedId: FEED_ID }),
  },
  {
    name: "record-inbox-item",
    displayName: "Record inbox item",
    description: `Record a mention, comment or message by hand (from a platform the inbox does not poll). With accountId it belongs to that account's scope; it is triaged on the next inbox run.${OWN}`,
    parametersSchema: schema(["kind", "body"], {
      kind: choice(["comment", "mention", "message"], "What it is"),
      body: text("The text, as written"),
      accountId: text("The account it came in on (from list-connected-accounts)"),
      author: text("Who wrote it (name or handle)"),
      ...scope,
    }),
  },
  {
    name: "list-inbox",
    displayName: "List social inbox",
    description: `Return the comments and mentions of one scope, newest first. Every triaged item carries triage (needsReply, intent, sentiment, escalate, source jev or rules); never reply to escalated items.${OWN}`,
    parametersSchema: schema([], {
      status: choice(["new", "read", "replied"], "Only items in this status"),
      limit: int("Most items to return, 1–500 (default 50)"),
      ...scope,
    }),
  },
  {
    name: "mark-inbox-read",
    displayName: "Mark inbox item read",
    description: "Mark an inbox item as read (handled, or nothing to answer).",
    parametersSchema: schema(["itemId"], { itemId: ITEM_ID }),
  },
  {
    name: "reply-inbox",
    displayName: "Reply to inbox item",
    description:
      "Reply to a comment or mention through the platform. Unless agent replies are enabled in settings, the reply is saved as a suggestion that a person sends. On X it is always a suggestion, which a person posts on X. Platforms without a reply API get a draft post.",
    parametersSchema: schema(["itemId", "body"], { itemId: ITEM_ID, body: text("The reply text") }),
  },
  {
    name: "record-post-metrics",
    displayName: "Record post metrics",
    description: "Record engagement you saw on the platform for a post the metrics job cannot read. Only numbers you observed; never estimates.",
    parametersSchema: schema(["postId"], {
      postId: POST_ID,
      views: int("Views or impressions seen (whole number ≥ 0)"),
      likes: int("Likes or reactions seen (whole number ≥ 0)"),
      comments: int("Comments seen (whole number ≥ 0)"),
      shares: int("Shares, reposts or saves seen (whole number ≥ 0)"),
    }),
  },
  {
    name: "recollect-post-metrics",
    displayName: "Recollect post metrics",
    description:
      "Admin backfill: re-read the platform's numbers for the latest passed snapshot window of recently published destinations and fill empty (null) cells. Never overwrites a number. Run it after a provider fix, an account reconnect or a new page connect. Returns one result per destination and totals.",
    parametersSchema: schema([], {
      destinationId: text("Only this destination (omit for all recent published ones)"),
      sinceDays: int("Published within this many days, 1-32 (default 14)"),
      limit: int("Most destinations to process, 1-50 (default 50)"),
    }),
  },
  {
    name: "post-analytics",
    displayName: "Post analytics",
    description: `Latest engagement per destination for one post, or totals for one scope, from snapshots at 1h, 24h, 7d and 30d.${OWN}`,
    parametersSchema: schema([], { postId: text("One post's numbers (omit for the scope's totals)"), ...scope }),
  },
  ...growthToolDeclarations(GROWTH_TOOL_OPTIONS),
  {
    name: "propose-feature-question",
    displayName: "Propose feature question",
    description:
      `Feature discovery: add a question Jev answers about every post caption, or retire one. New questions apply to new posts and backfill the last 90 days; at most 12 active. Propose questions that separate the top posts from the bottom ones in performance-review.${OWN}`,
    parametersSchema: schema([], {
      ...scope,
      op: choice(["add", "retire"], "add (default) a question, or retire one by key"),
      key: text("Short snake_case key, e.g. has_price (retire: the key to retire)"),
      type: choice(["noul", "choice", "score"], "noul (yes/no), choice (one of options) or score (one of levels)"),
      question: text("The question about the caption, e.g. Does the caption mention a price?"),
      options: ids("choice: the allowed answers"),
      levels: ids("score: the levels, lowest first"),
    }),
  },
  {
    name: "set-focus",
    displayName: "Set the monthly focus",
    description:
      `Set one scope's focus for this month: one theme, one audience, one ask, one number, and the real material the posts are built from. Every plan, hook and post of the month serves it. get-playbook returns it and says when it is missing or out of date. A focus of an earlier month is closed first: pass learned (what worked and what did not, from hook-board).${OWN}`,
    parametersSchema: schema(["theme", "audience", "offer", "proof", "metric"], {
      ...scope,
      month: text("YYYY-MM. Default and only: this month."),
      theme: text("What the month is about, one line. E.g. \"Getting paid on time without chasing\"."),
      audience: text("Who it is for: one kind of person and the moment they are in."),
      offer: text("The one thing we want them to do (book a call, install the app, reply)."),
      proof: ids("Real material to build from: a result with its source, a client story with consent, a real screen, a number. 1-10 items. Never invented: ask for it if you have none."),
      metric: text("The one number that says the month worked, e.g. \"booked calls from social\" or \"installs\"."),
      learned: text("Required when an earlier month's focus is still open: what that month taught (hooks and formats to keep, and to drop)."),
    }),
  },
  {
    name: "get-cadence",
    displayName: "Get posting cadence",
    description: `The scope's posting cadence (posts a day per account, days, hours; a person sets it on the Growth tab) and, for the days ahead, each account's posts against it and the free slots (local time, instant and accounts). No cadence: you decide how many posts. Also returns defaultDestinations (the account ids saved with set-default-destinations, or null). Draft one post per free slot with that scheduledAt.${OWN}`,
    parametersSchema: schema([], { ...scope }),
  },
  {
    name: "hook-board",
    displayName: "Hook board",
    description:
      `Which parts of the posts worked in one scope: published posts grouped by their tags (hook:<name>, body:<name>, cta:<name>), with people reached, actions per 100 reached, and a verdict per part (double down, keep testing, drop, or too little reach to judge). Names the control: the best hook, body and ask so far. Read it before you plan a week and when you close a month.${OWN}`,
    parametersSchema: schema([], { ...scope, periodDays: int("Days to look back, 7-90 (default 28)") }),
  },
  {
    name: "account-analytics",
    displayName: "Account analytics",
    description: `Engagement totals per account of one scope (latest snapshot per destination).${OWN}`,
    parametersSchema: schema([], { ...scope }),
  },
  // Reddit Watch & Opportunity Queue (0.21.0)
  {
    name: "get-reddit-watch",
    displayName: "Get Reddit watch rule",
    description: `Read this scope's Reddit Watch settings (enabled flag, connected Reddit account, subreddits, keywords, pitch, daily cap). Only a signed-in person can turn Reddit Watch on or edit it.${OWN}`,
    parametersSchema: schema([], { ...scope }),
  },
  {
    name: "list-reddit-opportunities",
    displayName: "List Reddit thread opportunities",
    description: `List discovered Reddit threads for this scope (Google Page-1 threads first, then highest match score). Draft genuinely helpful replies via create-post with replyToUrl set to the threadUrl and link them with link-reddit-reply.${OWN}`,
    parametersSchema: schema([], {
      status: choice(["new", "drafted", "replied", "dismissed"], "Filter by status"),
      source: choice(["reddit_search", "google_p1"], "Filter by discovery source"),
      limit: int("Max opportunities to return (1–100, default 30)"),
      ...scope,
    }),
  },
  {
    name: "upsert-reddit-opportunity",
    displayName: "Record Reddit thread opportunity",
    description: `Record or upgrade a discovered Reddit thread (e.g. a Google Page-1 ranking thread from site:reddit.com search) into this scope's Reddit opportunity queue (deduped by thread).${OWN}`,
    parametersSchema: schema(["threadUrl"], {
      threadUrl: text("Canonical reddit.com thread or comment URL"),
      title: text("Thread title"),
      snippet: text("Short relevant excerpt from the thread"),
      source: choice(["reddit_search", "google_p1"], "Discovery source (default reddit_search)"),
      googleQuery: text("For google_p1: the search query that surfaced this thread"),
      googlePosition: int("For google_p1: Google ranking position (1–100)"),
      matchScore: int("Match score 0–100"),
      ...scope,
    }),
  },
  {
    name: "dismiss-reddit-opportunity",
    displayName: "Dismiss Reddit opportunity",
    description: "Mark a Reddit thread opportunity dismissed (archived, off-topic, or self-promo disallowed by subreddit rules).",
    parametersSchema: schema(["opportunityId"], {
      opportunityId: text("Opportunity id from list-reddit-opportunities"),
    }),
  },
  {
    name: "link-reddit-reply",
    displayName: "Link Reddit reply draft to opportunity",
    description: "Link a created Social draft/published reply post (with replyToUrl) to its Reddit opportunity so it is not drafted twice.",
    parametersSchema: schema(["opportunityId", "postId"], {
      opportunityId: text("Opportunity id"),
      postId: POST_ID,
      replied: { type: "boolean", description: "True once published (default false = drafted)" },
    }),
  },
];
