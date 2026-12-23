import type { JsonSchema, PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { COCKPIT_ROUTE, DECISIONS_ROLLUP_JOB, decisionsRollupSettingSchema, jevConfigSchema, MEMORY_TOOLS, secretField, SETUP_STATUS_ROUTE } from "@partnersinbiz/pib-plugin-kit";
import { JOBS, PLUGIN_KEY, ROUTINES, ROUTINE_TITLES, SKILL_SLUGS, VERSION } from "./constants.js";
import { SKILLS } from "./skills.js";
import { COCKPIT_TOOLS, TOOL_NAMES } from "./tools.js";
import { OPS_TOOL_NAMES } from "./ops-tool-declarations.js";
import { PAPER_TOOL_NAMES } from "./paper-tool-declarations.js";
import { HARNESS_TOOL_NAMES } from "./harness-tool-declarations.js";
import { DEFAULT_PAUSE_ORDER, DEFAULT_TRIGGER_FAILURES, DEFAULT_TRIGGER_AGENTS } from "./governor-model.js";

export { JOBS, VERSION };

const tool = (name: string) => `${PLUGIN_KEY}:${name}`;

export const DAILY_ROUTINE_DESCRIPTION = `Daily operations review. Follow the ${SKILL_SLUGS.operator} skill.

1. Call ${tool(TOOL_NAMES.brief)}.
2. Health first: follow each problem's fix; hand broken work to the agent that owns it and wake it. Comment what you did on the System health issue. The checks include agent drift (skills, tool access, run profile), spend and the plan limit, review coverage, client effort, credential expiry, owner confirmations and the Needs-you backlog: the skill's references say what to do for each.
3. Check the team: routines on, roles staffed (Setup → Team), questions to the owner answered (\`asks\`, oldest first on the brief).
4. Route every unassigned issue (\`unassigned\`) to the agent in the role that owns the work.
5. Unblock agents: answer from context, reassign, or hand off. Only a real grant or decision goes to the owner, with ${tool(TOOL_NAMES.askOwner)}.
6. Work the stuck stages (\`stuckFlows\`): wake or hand off to the agent each one waits on; one waiting on a person goes on the brief.
7. Check everything waiting on the owner. If an agent could do it, hand it to that agent.
8. Make sure today's important work has an agent and is not blocked.
9. Look at \`improvements\` (overdue first) and any close-out review or business review issue assigned to you: do them, or hand the change to the agent that owns it.
10. Write the morning edition of the Daily Paper: call ${tool(PAPER_TOOL_NAMES.assignment)} (edition morning) for the sections the owner asked for, then publish with ${tool(PAPER_TOOL_NAMES.publish)}: headline, standfirst, figures and one entry per section, with **Outward sends today** (the brief's \`outwardSends\`: one line each, issue | client | channel | what, then the count) in the client section. It posts the copy on the Daily brief issue itself; do not also call ${tool(TOOL_NAMES.postBrief)}.
11. Close this issue with one line: fixed, handed off, waiting on the owner.

Never approve money or legal items, never change budgets, never send or publish anything yourself.`;

export const WEEKLY_ROUTINE_DESCRIPTION = `Weekly retro. Follow the ${SKILL_SLUGS.operator} skill.

1. Call ${tool(TOOL_NAMES.brief)} with windowHours 168, and ${tool(TOOL_NAMES.scorecards)}.
2. Call ${tool(OPS_TOOL_NAMES.measure)} (windowHours 168, parts agents, projects, trees, review, limits, clients) and ${tool(HARNESS_TOOL_NAMES.audit)}: cost (notional USD, tokens), run time, retries, cost per finished issue, review coverage, plan limits, client effort vs paid, plus unattended harness friction and prompt anti-patterns.
3. Call ${tool(MEMORY_TOOLS.review)}. Merge likely duplicates (keep the better one, mark the other superseded), fix or archive noisy and wrong facts, move company-wide facts that name a client to that client, record each pinned fact that describes a tool (\`skillCandidates\`) as an improvement, and note how briefs did. Feedback coverage low or zero is NO SIGNAL: say so, never count it as good news.
4. Call ${tool(OPS_TOOL_NAMES.improvementList)} (open) and the brief's \`improvements\`: for each one past its re-check date record the number or drop it; say which recent ones improved, did not change or got worse.
5. Post a "Weekly retro" with ${tool(TOOL_NAMES.postBrief)}: what worked, what failed (from the measure report, not only failed runs), one scorecard line per agent (runs, failures, notional spend, cost per finished issue, key quality metric), one line on company memory (facts, briefs, feedback coverage), one line on harness friction, one line on improvements, one line on goals, and at most 3 proposals (mark the ones that need the owner's yes). Record every proposal with ${tool(OPS_TOOL_NAMES.improvementPropose)}: the number it should move, where it stands, the target, the re-check date.
6. Carry out the proposals that do not need the owner, then close this issue.`;

const instanceConfigSchema: JsonSchema = {
  type: "object",
  title: "Cockpit settings",
  description:
    "Save this once for each company. Saving is what lets the Cockpit act for that company on its own: the hourly System health issue and team roles, answers to agents' questions, client onboarding, and the CRM client list company memory uses.",
  properties: {
    escalation: {
      type: "object",
      title: "Escalation ladder",
      description: "Blocked issues with no way out go up the reporting chain; the last level is the COO agent. No Unblock issue is assigned to a person.",
      properties: {
        enabled: { type: "boolean", title: "Escalate stuck blocked issues", description: "Turn off to stop the ladder creating Unblock issues.", default: true },
        cooAgentId: { type: "string", title: "COO agent (optional)", description: "The agent for the last level. Left blank, the company's active agent with role COO is used." },
      },
    },
    clientSends: {
      type: "object",
      title: "Client sends (Tier A)",
      description: "PiB marks each routine client send with a comment starting OUTWARD SEND (Tier A):. The brief lists them, and for the first 14 days each one also shows as a dismissable info card.",
      properties: {
        infoCardsUntil: { type: "string", title: "Info cards until (ISO date)", description: "Tier A sends show as info cards in the owner's queue until this date. Left blank: 14 days after the Cockpit first saw this feature." },
      },
    },
    healthIssue: {
      type: "boolean",
      title: "System health issue",
      description: "Keep one open issue listing current problems (bad checks, plugins not reporting, agents in error or at 80% of budget, failing routines and runs, issues blocked or stalled). It closes itself when all is ok.",
      default: true,
    },
    notionalDailyUsd: {
      type: "number",
      title: "Daily AI spend limit (notional USD, optional)",
      description:
        "Claude runs on a flat plan, so agent budgets never fill: they count billed cents and the plan bills none. The Cockpit measures notional USD instead (what the same tokens would cost at list price) and raises a health alert when the last 24 hours reach this number. Leave blank for no daily limit. A sudden jump to more than twice the usual is flagged either way.",
      minimum: 0,
    },
    notionalWeeklyUsd: {
      type: "number",
      title: "Weekly AI spend limit (notional USD, optional)",
      description: "A health alert when the last 7 days of notional spend reach this number. Leave blank for no weekly limit.",
      minimum: 0,
    },
    browserLive: {
      type: "string",
      title: "Live browser (owner company only)",
      description:
        "Off: nobody can watch the agents' browser. View: the owner or an admin can watch it live, read only, from Cockpit -> Browser. Take over: also keyboard and mouse for one login at a time, for at most 20 minutes, then \"Done - resume agent\" wakes the tasks that waited for that login. Agents can never use it.",
      enum: ["off", "view", "takeover"],
      default: "off",
    },
    usdRate: {
      type: "number",
      title: "Rand per US dollar",
      description: "Only used to set the agents' notional spend on a client against what that client paid (invoices are in rand). A planning figure, not a quote. Default 18.",
      minimum: 0,
    },
    effortAlertRatio: {
      type: "number",
      title: "Client effort alert (share of what they paid)",
      description: "Warn when a customer's notional AI spend over 30 days is at least this share of what they paid in the same time (default 0.5, half).",
      minimum: 0,
    },
    githubCi: {
      type: "object",
      title: "GitHub CI webhook",
      description: "Lets a failed GitHub check comment on the ticket. Webhook URL: /api/plugins/partnersinbiz.cockpit/webhooks/github-ci, events: Check suites, Pull request review comments, Pull request reviews.",
      properties: {
        webhookSecret: secretField("Webhook secret", "The company secret GitHub signs deliveries with."),
        previousWebhookSecret: secretField("Previous webhook secret", "The old secret, still accepted for 24 hours after the rotation time below."),
        rotatedAt: { type: "string", title: "Rotated at (ISO time)", description: "When the secret was changed. The previous secret stops working 24 hours later." },
        allowedOwners: { type: "array", title: "Allowed GitHub owners", items: { type: "string" }, default: ["Partners-in-Biz"] },
      },
    },
    ownerDigest: {
      type: "object",
      title: "Owner's daily digest",
      description: "Once a day at 16:00 (SAST) the Cockpit opens one issue for the owner that lists everything waiting on them, grouped by where they act. While it is on, a task that lands on the owner no longer sends its own push: only the digest and a critical issue do.",
      properties: {
        enabled: { type: "boolean", title: "Post the daily digest", default: true },
      },
    },
    decisionRights: {
      type: "object",
      title: "Who decides (decision rights)",
      description:
        "One agent decides each class of sign-off, so only the six hard stops reach the owner (client production, money over R500 or any quote, invoice, price or subscription, logins and devices only the owner has, legal text or a client commitment, a public store release, deleting data with no way back). A question an agent raises with ask-owner that is none of these goes to the seat for its class at once. Seats are agent ids, so a rename changes nothing. With no seat set, every question goes to the owner as before.",
      properties: {
        enabled: { type: "boolean", title: "Route questions to the deciding seats", default: true },
        ownProducts: { type: "array", title: "Our own products", description: "Names as agents write them. A release that names none of these is treated as a client's and goes to the owner.", items: { type: "string" } },
        seats: {
          type: "object",
          title: "Seats (agent ids)",
          properties: {
            release: { type: "string", title: "Release of our own products" },
            planTechnical: { type: "string", title: "Technical plans" },
            planBusiness: { type: "string", title: "Business plans" },
            access: { type: "string", title: "Access that already exists (a stored secret, a tool grant)" },
            social: { type: "string", title: "Social posts for our own brands" },
            storeListing: { type: "string", title: "Store listing text and pictures" },
            seo: { type: "string", title: "SEO page refresh or internal links on a client site" },
            root: { type: "string", title: "Root on the server, a board-only setting" },
            instructions: { type: "string", title: "Instruction and skill file changes" },
            other: { type: "string", title: "Anything else (also the last seat before the owner)" },
          },
        },
      },
    },
    standingQueueIssues: {
      type: "array",
      title: "Standing queue issues (never on the owner's list)",
      description: "Issue identifiers, e.g. PAR-9356. An open issue listed here is left out of the owner's waiting list and the unassigned count: it is a queue that is worked through, not a decision. With any issue listed, the Finish setup row (a board ask) also waits on the queue, not on the owner.",
      items: { type: "string", pattern: "^[A-Z][A-Z0-9]*-\\d+$" },
      default: [],
    },
    access: {
      type: "object",
      title: "Access look-up and requests",
      description:
        "Agents look access up with access-check and ask the seat that decides access (Who decides, Access that already exists) with access-request. That seat gives a tool itself. Attaching a stored secret is a board-only call, so its yes puts one line on the board queue issue below. A payment, banking or personal login is never given by an agent.",
      properties: {
        boardQueueIssue: { type: "string", title: "Board queue issue", description: "The issue the board works through (identifier, e.g. PAR-9356). A yes for a stored secret posts one line there, in a fixed format." },
        neverGrant: { type: "array", title: "Never grant (owner only)", description: "Plain text. A stored secret or a tool whose name contains one of these is never given by an agent, on top of the built-in rule for payment, banking and personal logins.", items: { type: "string" } },
        grantLookupTools: { type: "boolean", title: "Keep access-check and access-request callable by every seat whose tools grant names its tools", default: true },
        operatorUserId: {
          type: "string",
          title: "Operator for agent access grants (user id)",
          description:
            "The user id of an owner or admin. While set, the seat that decides access may give one existing tool to one agent seat itself, only on an open access request with nobody but owners and admins behind it and its task. The record names this person, the deciding seat and its run. Leave empty to turn it off: then only a person gives access. Never local-board.",
        },
      },
    },
    credentialSeed: {
      type: "boolean",
      title: "Load Partners in Biz's own credentials list (owner company only)",
      description:
        "Tick this ONLY on Partners in Biz's own company. It fills the credentials register with PiB's own 22 starting entries (the GitHub, Cloudflare, Resend and Claude tokens, the server keys and the backup key: names and where they live, never a value) and warns about the exposed ones. Leave it off for every client company: their register then starts with only generic rows for the modules they use (no Partners in Biz entries), and you or the Operator record their own credentials.",
      default: false,
    },
    credentialChecks: {
      type: "object",
      title: "Credential checks (optional)",
      description:
        "Pick a company secret for each provider and the daily check calls it once (one cheap read, never storing or showing the value) to see whether the credential is still accepted and, for GitHub and Cloudflare, when it expires. Without one the register still warns before an expiry date you recorded.",
      properties: {
        github: secretField("GitHub token", "The company secret holding the GitHub token agents push with (read-only check: GET /user). The hourly merged-PR check also reads pull request state with it, so a question asking the owner to merge a PR is settled once it is merged."),
        cloudflare: secretField("Cloudflare API token", "A Cloudflare API token (checked with the token verify call)."),
        resend: secretField("Resend API key", "The Resend key (checked with a read-only call; a sending-only key counts as live)."),
      },
    },
    jev: {
      ...jevConfigSchema(),
      title: "Smart matching for company memory (optional)",
      description:
        "Google Gemini Decisions API picks which remembered facts each task needs, so agents get a short, relevant brief. Only the task's title and description and the candidate facts are sent. Without a key, briefs use keyword and recency matching (same size limit). Pick the same GEMINI_API_KEY Paperclip secret you use in the other PiB plugins.",
    },
    decisionsRollupEnabled: decisionsRollupSettingSchema(),
    governor: {
      type: "object",
      title: "Agent governor (optional)",
      description: "Pauses agents when quota failures exceed configured thresholds, and resumes them once the canary confirms recovery.",
      properties: {
        enabled: {
          type: "boolean",
          title: "Enable agent governor",
          description: "When enabled, the governor monitors quota failures and pauses agents to preserve service stability.",
          default: true,
        },
        pauseOrder: {
          type: "array",
          items: { type: "string" },
          title: "Pause order (optional)",
          description: "Agent names in the order they should be paused. Names not matching any agent are skipped. Defaults to the built-in order that preserves canary integrity.",
          default: [...DEFAULT_PAUSE_ORDER],
        },
        triggerFailures: {
          type: "integer",
          title: "Failure threshold",
          description: "Number of total failures needed to trigger a pause (default 3).",
          minimum: 1,
          default: DEFAULT_TRIGGER_FAILURES,
        },
        triggerAgents: {
          type: "integer",
          title: "Agent count threshold",
          description: "Number of distinct agents that must exceed the failure threshold to trigger a pause (default 2).",
          minimum: 1,
          default: DEFAULT_TRIGGER_AGENTS,
        },
      },
    },
    pushEnabled: {
      type: "boolean",
      title: "Push notifications enabled",
      description: "Enable push notifications to subscribed devices. When disabled, push requests return immediately without network calls.",
      default: false,
    },
    vapidSubject: {
      type: "string",
      title: "VAPID subject (optional)",
      description: "The mailto or https URI for VAPID JWT signing. Defaults to mailto:cockpit@partnersinbiz.online.",
      default: "mailto:cockpit@partnersinbiz.online",
    },
    edgeWatch: {
      type: "object",
      title: "Edge watch (optional)",
      description: "Announces when new blocker edges (issue relations) are created, notifying both blocked and blocker issues.",
      properties: {
        enabled: {
          type: "boolean",
          title: "Enable edge watch",
          description: "When enabled, posts comments on issues when a new blocker edge is created.",
          default: true,
        },
      },
    },
    riskTierClose: {
      type: "object",
      title: "Risk-tier auto-close for low-tier issues (optional)",
      description: "Automatically closes LOW-tier in_review issues when Code Reviewer and Dogfood Tester both give PASS verdicts.",
      properties: {
        enabled: {
          type: "boolean",
          title: "Enable risk-tier auto-close",
          description: "When enabled, closes LOW-tier in_review issues with required PASS verdicts from role agents.",
          default: false,
        },
      },
    },
  },
};

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_KEY,
  apiVersion: 1,
  version: VERSION,
  displayName: "Cockpit",
  description:
    "One place to run the company: what waits on you (questions from agents first), what the agents did, money, pipeline, marketing, delivery, agent cost and quality, and system health. Owns the Operator (chief of staff) and Reviewer roles, the company operating manual and profile, and the company memory every agent reads (a short, filtered brief per task).",
  author: "Partners in Biz",
  categories: ["workspace", "automation"],
  instanceConfigSchema,
  capabilities: [
    "companies.read",
    "issues.read",
    "issues.create",
    "issue.documents.write",
    "issues.update",
    "issues.wakeup",
    "issue.comments.create",
    "issue.comments.read",
    // 0.21.2: waiting rows whose issue is hidden (404) or that repeat a sign-off are dropped.
    // 0.21.1: the owner's daily digest lists the host's approval cards that wait on a person (ctx.issues.listInteractions). Read only; a new capability, so the release is stop-first.
    "issue.interactions.read",
    "issue.relations.read",
    "issue.attachments.read",
    "approvals.read",
    // 0.33.0 (PAR-15315 T2): Cockpit → Decide resolves the owner's approvals, confirmation cards and asks as the owner.
    // Only `decide-actions.ts` calls them (tests/act-as-person.spec.ts), and only for the company's owner; the host
    // re-checks an active non-viewer member. Three new capabilities, so the release is stop-first (DEPLOY.md).
    "approvals.respond",
    "issue.interactions.respond",
    "issue.comments.create_human_attributed",
    "agents.read",
    "agents.pause",
    "agents.resume",
    "agents.invoke",
    "routines.managed",
    "skills.managed",
    "authorization.grants.read",
    "authorization.grants.write",
    // Company goals mirrored to the host's goals, and the company's members (the single-admin check).
    "goals.read",
    "goals.create",
    "goals.update",
    "access.members.read",
    // PAR-16299: per-member cost beside revenue (owner-only member economics).
    "costs.by-user.read",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    // Reads the harness task's `output` document itself when it grades a golden scenario (skill-eval record), so the agent that ran it cannot say what came back.
    "issue.documents.read",
    "agent.tools.register",
    "jobs.schedule",
    // The nightly Gemini Decisions spend rollup (PAR-21483 T3b). Stop-first.
    "finance.events.create",
    "events.subscribe",
    "events.emit",
    "api.routes.register",
    "plugin.state.read",
    "plugin.state.write",
    "secrets.read-ref",
    // 0.16.0: GitHub check_suite webhook (POST .../webhooks/github-ci); a new capability, so the host asks for approval on upgrade.
    "webhooks.receive",
    "ui.page.register",
    "ui.sidebar.register",
    "ui.dashboardWidget.register",
    // 0.29.0 (PAR-14514 S3): Watch live. The browser-live websocket route returns the pib-browser daemon's local socket;
    // core signs the upgrade for a signed-in person only. A new capability, so the release is stop-first (DEPLOY.md).
    // The worker's own calls to that socket (/status) are plain node:http and claim no capability (design 3, F22).
    "websocket.local",
    // 0.31.3: the Watch live toolbarButton slot (PAR-14752) needs it; the host refused 0.31.x without it (PAR-14783). A new capability, so the release is stop-first (DEPLOY.md).
    "ui.action.register",
    // PAR-16238 T3: the task side panel's "Live browser" tab (taskSidePanelTab slot). A new capability, so the release is stop-first (DEPLOY.md).
    "ui.detailTab.register",
    // PAR-16646: the monthly verification report maps each project to its workspace repo URL (ctx.projects.listWorkspaces). The shared
    // coreReadTables list has no project_workspaces, so this is the plugin-only way. A new capability, so the release is stop-first.
    "project.workspaces.read",
    // PAR-23228: access-request on the private issue the calling run is bound to
    // (every other tool hides it again, register.ts). New capability: stop-first.
    "issues.read.run-bound-private",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  // finance_events and cost_events (0.46.0, PAR-21483 T2a): the project cost report. The host lists finance_events for
  // Cockpit only; every read filters company_id and selects no per-person column. New core reads: stop-first.
  database: { namespaceSlug: "cockpit", migrationsDir: "migrations", coreReadTables: ["issues", "issue_comments", "heartbeat_runs", "issue_relations", "projects", "finance_events", "cost_events"] },
  tools: COCKPIT_TOOLS,
  webhooks: [
    {
      endpointKey: "github-ci",
      displayName: "GitHub CI failures",
      description: "POST /api/plugins/partnersinbiz.cockpit/webhooks/github-ci: GitHub check_suite, pull_request_review_comment and pull_request_review events (the review ones comment once per GitHub id and wake the assignee). Checked by X-Hub-Signature-256 against the secret in settings (githubCi.webhookSecret). A failed, timed out or cancelled suite on a feat/PAR-<n>- branch comments once per commit on that open issue.",
    },
  ],
  jobs: [
    { ...DECISIONS_ROLLUP_JOB },
    {
      jobKey: JOBS.reemitRoles,
      displayName: "Re-send team roles",
      description: "Every hour, re-sends each company's team (Operator, Reviewer, owner, and every role's agent and status) to the other plugins (events can be lost), and links hires whose agent appeared.",
      schedule: "10 * * * *",
    },
    {
      jobKey: JOBS.healthAlerts,
      displayName: "System health check",
      description: "Every hour: opens, updates or closes one System health issue per company (bad checks, warnings older than a day, plugins not reporting, agents in error or at 80% of budget, routines that failed their last run, agents that fail too often or the same way, issues that keep failing, issues blocked or stalled with nobody to move them), and settles questions to the owner whose reply was missed.",
      schedule: "20 * * * *",
    },
    {
      jobKey: JOBS.memoryUpkeep,
      displayName: "Company memory upkeep",
      description: "Daily: archives facts past their expiry date, and keeps each client and area under its cap by archiving the least useful unpinned facts (never deleted).",
      schedule: "30 1 * * *",
    },
    {
      jobKey: JOBS.closeoutSweep,
      displayName: "Close-out reviews",
      description: "Daily: opens one close-out review for the Operator for each finished project (after a quiet spell), closed epic or evergreen milestone the events missed, at most three per company a day. Each review carries the numbers already gathered.",
      schedule: "20 4 * * *",
    },
    {
      jobKey: JOBS.improvementsRecheck,
      displayName: "Improvements re-check",
      description: "Daily: measures again every improvement whose re-check date has come and records improved, no change or worse with both numbers; opens an improvement for a pinned fact that describes how a tool behaves.",
      schedule: "40 4 * * *",
    },
    {
      jobKey: JOBS.agentResearch,
      displayName: "Weekly agent research",
      description: "Monday 06:00 SAST: for the five distilled agents that failed most in the last 7 days (at least 20 runs, no open improvement or Distill: issue), opens one issue for the Reflection Coach with the measure brief, the failure breakdown and the current template hash. At most one per agent per week.",
      schedule: "0 4 * * 1",
    },
    {
      jobKey: JOBS.credentialsCheck,
      displayName: "Credentials check",
      description: "Daily: calls each provider it has a company secret for (one read-only request, never storing the value) and settles the expiry alerts: 30 days, 7 days, expired, refused. Loads Partners in Biz's own starting entries only for the company that ticked \"Load Partners in Biz's own credentials list\".",
      schedule: "50 3 * * *",
    },
    {
      jobKey: JOBS.acceptanceNightly,
      displayName: "Nightly acceptance request",
      description: "Every night, for each company that staffed an Acceptance agent: opens one request for it to work the nightly journey (a lead captured and qualified on the canary client). Does nothing for a company with no Acceptance agent.",
      schedule: "40 2 * * *",
    },
    {
      jobKey: JOBS.businessReview,
      displayName: "Weekly business review",
      description: "Mondays before the Weekly retro: records each active goal's number and opens one business review issue for the Operator comparing the week's actuals to the targets.",
      schedule: "30 4 * * 1",
    },
    {
      jobKey: JOBS.verificationMonth,
      displayName: "Monthly verification report",
      description: "The 1st of each month, 05:00 UTC: for the month that just ended, per repo, the merged PRs, the Revert PRs and revert rate (GitHub search), the first-pass review rate per reviewer seat and the notional spend by build / verify / plan / other seats. Opens one issue for the Operator per company-month; a rerun updates it. Does nothing for a company without an Operator.",
      schedule: "0 5 1 * *",
    },
    {
      jobKey: JOBS.costReportMonth,
      displayName: "Monthly project cost report",
      description: "The 1st of each month, 05:00 UTC: for the month that just ended, the cost per project (agent hours, notional spend, cash AI and generations). Opens one issue for the Operator per company-month (no project, so it stays company-level); a rerun updates it. Saves the CSV to the company Drive. Does nothing for a company without an Operator.",
      schedule: "0 5 1 * *",
    },
    {
      jobKey: JOBS.growthReview,
      displayName: "Weekly growth review",
      description: "Mondays 06:30 SAST: opens one growth review issue per scope owner (reconcile the ledger, one line per channel, goal proposals) and one hand-off per channel agent (performance review, at most two new experiments, pending playbook changes). Once a week per company.",
      schedule: "30 4 * * 1",
    },
    {
      jobKey: JOBS.governor,
      displayName: "Agent governor",
      description: "Every 15 minutes: monitors quota failures and pauses agents when thresholds are exceeded, then resumes them once the canary confirms recovery.",
      schedule: "*/15 * * * *",
    },
    {
      jobKey: JOBS.pushDigest,
      displayName: "Overnight push digest",
      description: "Every night at 04:00 UTC (06:00 SAST): for each company, if any push_log rows with status 'deferred' exist created since 22:00 SAST, sends one digest push titled \"N items waited overnight\" with url /cockpit, then marks those rows 'collapsed'. Idempotent.",
      schedule: "0 4 * * *",
    },
    {
      jobKey: JOBS.askDeadlines,
      displayName: "Ask deadline sweep",
      description: "Every 15 minutes: for each company with cockpit enabled, finds asks with expired deadlines that are still open and have no defaultAppliedAt. For each due ask: an effect, a money, legal or grant question and a hard stop escalate and never apply; else if the standing policy covers it, applies via policy and posts a comment; else, once the question is 24 hours old and has a recommended answer, applies that answer and says so on the issue. Idempotent. The same sweep posts the owner's one daily digest from 16:00 SAST (one issue listing everything that waits on the owner, grouped by where they act), once a day.",
      schedule: "*/15 * * * *",
    },
    {
      jobKey: JOBS.browserLoginPush,
      displayName: "Browser login push",
      description: "Every minute, owner company with saved settings only: reads the browser daemon's waiting list and sends one critical push \"Login needed: <identity>\" per identity per episode (a reminder every 6 hours) when a task that would be woken waits on an expired login. The link opens the task's Live browser tab. Read only against the daemon: never opens a login and leaves the waiting list alone.",
      schedule: "* * * * *",
    },
    {
      jobKey: JOBS.hostedUsageRollup,
      displayName: "Hosted usage roll-up",
      description: "Daily at 04:30 SAST (02:30 UTC): for the owner company only, stores one row per hosted company and month with runs, notional spend (USD), done issues and agents. Counts and cost only; recomputes this month, and last month until 3 days after it ended.",
      schedule: "30 2 * * *",
    },
  ],
  apiRoutes: [
    // Read by the Cockpit page itself and the Setup plugin (kit contracts).
    { ...COCKPIT_ROUTE },
    { ...SETUP_STATUS_ROUTE },
    // Repairs: system actions taken to fix issues detected by the Cockpit's checks.
    { routeKey: "repairs-create", method: "POST", path: "/repairs", auth: "board", capability: "api.routes.register", companyResolution: { from: "body", key: "companyId" } },
    { routeKey: "repairs-list", method: "GET", path: "/repairs", auth: "board", capability: "api.routes.register", companyResolution: { from: "query", key: "companyId" } },
    // Governor rehearse: safely tests the quota governor with synthetic failures.
    { routeKey: "governor-rehearse", method: "POST", path: "/governor-rehearse", auth: "board", capability: "api.routes.register", companyResolution: { from: "body", key: "companyId" } },
    // Owner push: send critical push notifications from external systems to the owner.
    // Hosted usage (owner company only; any other company gets 403).
    { routeKey: "hosted-usage", method: "GET", path: "/hosted-usage", auth: "board", capability: "api.routes.register", companyResolution: { from: "query", key: "companyId" } },
    // Access look-up: the names-only lists (stored secret names, tool profiles, tool names) a script on the server pushes in. Never a secret value.
    { routeKey: "access-inventory", method: "POST", path: "/access-inventory", auth: "board", capability: "api.routes.register", companyResolution: { from: "body", key: "companyId" } },
    { routeKey: "owner-push", method: "POST", path: "/owner-push", auth: "board", capability: "api.routes.register", companyResolution: { from: "body", key: "companyId" } },
    // Watch live (PAR-14514 S3): ?companyId=...&ticket=... from browser.live.ticket. Owner company, owner or admin, signed-in person only.
    { routeKey: "browser-live", method: "GET", path: "/browser/live", transport: "websocket", auth: "board", capability: "api.routes.register", companyResolution: { from: "query", key: "companyId" } },
  ],
  routines: [
    {
      routineKey: ROUTINES.daily,
      title: ROUTINE_TITLES[ROUTINES.daily],
      description: DAILY_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "high",
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        { kind: "schedule", label: "Daily 07:00 SAST", enabled: true, cronExpression: "0 7 * * *", timezone: "Africa/Johannesburg", signingMode: null, replayWindowSec: null },
      ],
    },
    {
      routineKey: ROUTINES.weekly,
      title: ROUTINE_TITLES[ROUTINES.weekly],
      description: WEEKLY_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "medium",
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        { kind: "schedule", label: "Mondays 08:00 SAST", enabled: true, cronExpression: "0 8 * * 1", timezone: "Africa/Johannesburg", signingMode: null, replayWindowSec: null },
      ],
    },
  ],
  skills: SKILLS,
  ui: {
    slots: [
      { type: "page", id: "cockpit-page", displayName: "Cockpit", exportName: "CockpitPage", routePath: "cockpit" },
      { type: "sidebar", id: "cockpit-sidebar", displayName: "Cockpit", exportName: "CockpitSidebar", order: 5 },
      // Grouped navigation (pib-plugin-ui NAV_GROUPS): member plugins hide their own rows while these exist.
      { type: "sidebar", id: "pib-nav-clients", displayName: "Clients", exportName: "ClientsNav", order: 6 },
      { type: "sidebar", id: "pib-nav-marketing", displayName: "Marketing", exportName: "MarketingNav", order: 7 },
      { type: "sidebar", id: "pib-nav-finance", displayName: "Finance", exportName: "FinanceNav", order: 8 },
      { type: "sidebar", id: "pib-nav-hosted", displayName: "Hosted clients", exportName: "HostedClientsNav", order: 9 },
      // PAR-14752: Watch live chip on an issue (and an agent chat) while its agent has a live browser session; renders nothing otherwise.
      { type: "toolbarButton", id: "cockpit-browser-live-chip", displayName: "Watch live", exportName: "BrowserLiveChip", entityTypes: ["issue"] },
      // PAR-16238 T3: follow or take over the server browser in the task's side panel. Shown only while
      // `browser.live.tab-visible` (worker, owner/admin of the owner company) answers true for this task.
      {
        type: "taskSidePanelTab",
        id: "cockpit-browser-live-tab",
        displayName: "Live browser",
        exportName: "BrowserLiveTab",
        entityTypes: ["issue"],
        sidePanelTab: { visibilityDataKey: "browser.live.tab-visible", contentMode: "full-bleed" },
      },
      { type: "dashboardWidget", id: "cockpit-today", displayName: "Company today", exportName: "CompanyTodayWidget" },
    ],
  },
};

export default manifest;
