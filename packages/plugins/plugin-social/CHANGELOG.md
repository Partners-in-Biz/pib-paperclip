# Social changelog

## 0.40.7

- Pinterest sign-in now asks for `boards:write`, which Pinterest requires to create a Pin (PAR-23324). An account connected earlier must be reconnected to get it. A saved `platforms.pinterest.scopes` setting still replaces the defaults, so it needs `boards:write` too.
- No migration, no new capability. Rollback: deploy 0.40.6.

## 0.40.6

- Pinterest API sandbox: when **Use the Pinterest API sandbox** is enabled and `GET /v5/boards` returns no boards, automatically create `"Sandbox Test Board"` via `POST /v5/boards` so connecting works without manual API setup.

## 0.40.5

- Add a **Use the Pinterest API sandbox** checkbox in Social plugin settings (`platforms.pinterest.useSandbox`, off by default) that routes Pinterest v5 API calls (token exchange/refresh, profile, boards, pins, analytics) to `https://api-sandbox.pinterest.com/v5` so Trial apps can test and record review videos before Standard access is approved.

## 0.40.4

- TikTok account pictures: their signed links (`x-expires`, about two days) are now renewed by the hourly `refresh-tokens` job, and the page no longer requests one that has run out (PAR-23311).
- No migration, no new capability. Rollback: deploy 0.40.3.

## 0.40.3

- Facebook, Instagram and Threads account pictures: their signed links run out after some weeks and then answer 403. The hourly `refresh-tokens` job now asks for a new link 48 h before the old one runs out (and renews the ones already dead), and the page no longer requests a link that has run out; it shows the platform's logo (PAR-23255).
- No migration, no new capability. Rollback: deploy 0.40.2.

## 0.40.1

- A copy that expired on its own says "Skipped automatically on ...", not "Skipped by a team member" (PAR-23097).
- No migration, no new capability. Rollback: deploy 0.40.0.

## 0.40.0

- One "Post by hand" card per scope per day (`hand-day:<own|company:<id>|contact:<id>|me:<userId>>:<day>`), in place of one per post (PAR-22483). It lists the waiting copies and what happened to the settled ones, closes when nothing on it waits, and reopens for a late copy. A personal copy is never on a company or client card.
- A copy nobody posted is skipped 72 h after its slot, by "automatically" and with a note. A copy approved after its slot gets its 72 h from the moment it started to wait. Setting `handPostExpiryHours`: 0 is off, else 24 to 720. A person can still mark it as posted.
- Upgrade without a script: open `post-by-hand:` cards close themselves with a link to the daily card. Expiry, moves and the sweep each handle at most 20 per company per run of `publish-due`, after the due posts. A company with no saved settings is left alone. Nothing is published or marked as posted.
- A card that cannot be opened or closed goes to the back of the queue, so it does not hold up the others. Account names, post text, skip reasons and agent names are shown on the card as plain text.

## 0.39.1

- `request-review` now says what happened: it returns `reviewIssueId`, and a `warning` with the reason when a review issue should have opened and did not (PAR-23020). The post stays in review. No warning for a personal post, or when no Reviewer is set and the client does not approve.
- A scope that requires the Reviewer while Social has none on record now warns too. The cause of the two missed reviews on 22 Dec is not confirmed: the server log had no line for them.
- `request-review` also warns when the issue opened but its agent was not woken (assignee refused), or when only the client-approval issue opened and no review was asked for. A failed write on the post's open issue keeps that issue's id.
- Opening or reusing a review issue logs `postId` and `issueId`.
- A Reviewer the hourly roles copy shows as paused or failing is checked live before it is dropped.
- A failed hand-off and an unusable Reviewer are logged at warn; the by-design "nothing opens" exit is logged at info.
- No migration, no new capability. Rollback: deploy 0.39.0.

## 0.39.0

- A post with a copy that waits for a person says "Waiting for hand post: <platform>" on the calendar, the Posts list and the post page, in place of "publishing" (PAR-22482).
- Skip asks for a reason. The server now requires it (3 to 500 characters) from people too.
- New "Skipped" filter on the Posts tab (read `social.skipped-posts`, newest 100, archived posts included). A post link opens a post that is not in the page's snapshot.
- A skipped copy shows who, when and why, and keeps "Mark as posted". The composer shows it but does not tick or send it.
- An archived post comes back to the lists when a copy is added, when it goes back to draft and when it is scheduled or retried. Before, it could publish while archived and out of sight.
- A failed read of the Skipped list or of one post says it could not load, not "No posts here" or "Post not found".
- No migration, no new capability. Rollback: deploy 0.38.0. Release together with the rest of the hand-post work (PAR-22393).

## 0.38.0

- `list-issue-attachments` and `import-media-from-attachment` work on a private issue when it is the one the calling agent's run is working on and that agent may read it (PAR-22444). Any other private issue answers the same "not found" as a missing one. The host decides, per call; Social has no rule of its own.
- New capability `issues.read.run-bound-private` (stop-first release). Deploy the core with PAR-22444 first: on an older core the issue is found but its attachment list is empty. No migration. Rollback: deploy the version before this one.

## 0.37.1

- The delegated approver of a scope, and its backup, can `detach-destination` a pending or failed destination on a post another creator made (PAR-22908). Editing text or media and attaching an account stay refused. The accounts are part of what a Reviewer passes, so an earlier pass stops counting after a detach.
- No migration, no new capability. Rollback: deploy 0.37.0.

## 0.37.0

- A copy that waits to be posted by hand can be skipped by a person or an agent (PAR-22481). The copy stays on the post as `skipped` with who, when and why; before, a skip deleted it.
- The post settles without a skipped copy: published + skipped is `published`, failed + skipped is `failed`. When every copy is skipped the post goes back to `approved` and is archived.
- New tool `skip-destination` (postId, destinationId, reason). Agents are always refused on a personal post. `detach-destination` no longer removes a waiting copy.
- "Mark as posted" works on a skipped copy too and brings an archived post back.
- A post's publish date is the date of its first published copy, not the moment it settles.
- Validation, the calendar check, the cadence record, the reused-media check, post analytics and the "no destination" checks of 0.32.1 leave skipped copies out.
- Migration 027 (additive). Rollback: revert the code only and keep the migration file; the old CHECK fails once a `skipped` row exists. Do not release before the rest of the hand-post work (PAR-22393) is in.

## 0.36.0

- TikTok videos can be sent with `PULL_FROM_URL` (PAR-22507). New setting under TikTok, "Verified media domains": a video on a listed host, answering over https without a redirect, is pulled by TikTok; every other video is uploaded as before. The list is empty by default, so nothing changes until an admin fills it in. A pull that TikTok does not clearly accept or refuse is not retried.
- No migration, no new capability. Rollback: deploy 0.35.1.

## 0.35.1

- `validate-post` warns when the Instagram caption (override, else body) has a web address. A warned post is not auto-approved (PAR-22664).
- The calendar check no longer opens an issue for free slots alone. It still does for missed posts, same-opening groups, dry-run escalations, a post not approved and due within 48 hours, or a changed focus / proof list. A check that stays quiet for that reason leaves the open calendar issue open (PAR-22664).

## 0.35.0

- TikTok Direct Post audit gaps (PAR-22506). "Save & send for review" and Approve stay disabled while TikTok's creator query is loading or failed; at the posting limit they say to try again later. The composer checks this whichever platform's tab is open.
- The Approve step of a post to a connected TikTok account shows who posts, who can view, the interactions, the commercial label and TikTok's consent line. My Social's Approve too.
- Only a person's click with that consent approves such a post. A delegated approver is refused; a Reviewer's pass, a policy change, the client's approval and the autonomy ladder wait for the click, also in a scope where only the client approves. The consent text is kept on the owner's sign-off.
- A connected TikTok account cannot be added to a post after its approval. Manual TikTok accounts work as before.
- Going back to draft withdraws the consent, whoever pulls the post back: sent for review again unchanged, it needs a new click.
- Migration 026 adds `posts.drafted_at` (nullable, no backfill). Rollback: deploy the version before it; the column and the notes on the sign-offs are ignored.

## 0.33.0

- An approved personal post without a publish time goes to its owner, not the Social agent (PAR-22655). The owner gets one task per post; the agent's "Schedule approved social posts" task now waits only for company and client posts.
- Posts approved before this version get their owner task the next time an agent closes an own-work schedule task. Archived posts are left out.
- The post card, composer and My Social overview no longer say the Social agent picks the time of a personal post.
- No migration, no new capability. Rollback: deploy 0.32.2.

## 0.32.2

- A call limited to a person's own companies now names that person when the run is someone else's, with the way out (take the task over, or change access in Setup under People). Who is allowed or refused is unchanged (PAR-22316, kit 0.58.1).

## 0.32.1

- A post with no destinations never shows as scheduled (PAR-22500). `detach-destination` that removes the last destination from a `scheduled` or `approved` post puts it back to `draft`; the time stays as the proposed time. The calendar, Posts list, overview and the Posts tab badge show such a row as "Not scheduled: add a destination", whatever its stored status. Deleting an account does the same for a post it leaves with no destination, and My Social refuses to schedule a post with none. Such a row no longer counts as scheduled in the Cockpit, the CRM tile or the calendar check, and the readiness check follows it up. No migration, no new capability. Rollback: deploy 0.30.4.

## 0.30.4

- "Approve post" and "Schedule approved post" rows under Waiting on you link to their post (`/social?tab=posts&post=<id>`), and the Social page opens it; a post that is gone shows "Post not found" (PAR-9994). No migration, no new capability. The draft link for My Social points at `/mysocial`. A personal (My Social) post no longer gets a Waiting on you row. Rollback: deploy 0.30.3.

## 0.30.3

- Src-only, skill text only (PAR-22281): `pib-social-publish` says what proves a post is scheduled or published: the plugin status plus the link.

## 0.30.2

- An account picture that is missing or no longer loads shows the platform's logo instead of a broken image: on Accounts, in the connect picker, in the composer's account chips and in the TikTok step. Facebook, Instagram and TikTok sign their picture links and let them expire. The feed preview falls back to the account's initial, as it does for an account without a picture.
- Platform badges show the real logos (inline shapes, Simple Icons, CC0) instead of letters.
- No migration. Rollback: deploy 0.30.0.

## 0.30.0

- YouTube posts are public by default (PAR-22430). A blank privacy used to upload as private and still show as published. The composer option reads "Default (Public)"; an explicit private or unlisted is sent as chosen.
- The video is read back after upload and the real visibility is stored beside the requested one. A private video shows "Uploaded, but private on YouTube" (`problem` on the post, in the list, the post page and `get-post`), is listed under Problems, not Published, and is left out of the published counts. A failed read-back shows "visibility not checked". Nothing is ever uploaded again for either.
- `collect-metrics` rereads published YouTube videos (never checked first, then daily while not public or under 32 days old), so old private ones show too.
- New tool `set-youtube-visibility`: one post, keeps the video's other status fields, returns the actual visibility and Google's error.
- No migration (uses `destinations.result`). Rollback: deploy 0.29.0; the extra result fields are ignored.

## 0.29.0

- `store-rendered-asset` accepts the `postId` of a personal draft (PAR-22324). The image and its alt text go in the queue owner's personal media and on the draft; there is no Drive copy (`drive: null`) and no `media.added` event. Same access rule as `update-post`: only the agent that created the draft, only in status `draft`. An agent's edit no longer lands when the owner approves the post meanwhile.
- Personal media fits only a personal post of the same owner. Before, its asset id also worked on a company post or in another person's queue; now it answers "Unknown media asset".
- Only the owner can complete the approval of a personal post, whatever the company's approval policy says. Before, a Reviewer agent's pass on a personal draft it had made itself could approve it when the policy asked for no team member.
- `request-review` on a personal draft opens no review issue, and `record-review-verdict` refuses a personal post: My Social has no review stage. Before, a set Reviewer got an issue for a post it could not open.
- A published personal post is no longer copied to the company Drive.
- `list-issue-attachments` and `import-media-from-attachment` still answer "not found" on a private issue: the host's attachment calls have no run-bound private read. The tool texts name the way around it. No migration, no new capability. Rollback: deploy 0.28.1.

## 0.28.0

- Gemini Decisions spend rollup (PAR-21483 T3b, PAR-21597), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes this plugin's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration. Rollback: deploy 0.27.9.

## 0.27.8

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.27.7.

## 0.27.7

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on inbox triage and post feature tagging: USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.
