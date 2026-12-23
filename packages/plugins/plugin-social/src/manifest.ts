import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { COCKPIT_ROUTE, DECISIONS_ROLLUP_JOB, SETUP_STATUS_ROUTE, withMemoryInstruction } from "@partnersinbiz/pib-plugin-kit";
import { buildInstanceConfigSchema, DEFAULT_TIMEZONE } from "./config.js";
import { SOCIAL_AGENT_CAPABILITIES, SOCIAL_AGENT_ICON, SOCIAL_AGENT_NAME, SOCIAL_HIRE_INSTRUCTIONS, SOCIAL_HIRE_ROLE } from "./hire.js";
import { FEATURE_VIDEO_ROUTINE_KEY, PLAN_ROUTINE_KEY, PLUGIN_ID, REDDIT_ROUTINE_KEY, SOCIAL_AGENT_KEY, SOCIAL_PROJECT_KEY } from "./platforms.js";
import { POST_CARD_SLOT } from "./slots.js";
import {
  DESIRED_SKILLS,
  FEATURE_VIDEO_ROUTINE_DESCRIPTION,
  FEATURE_VIDEO_ROUTINE_TITLE,
  PIB_ONLY_SKILLS,
  PLAN_ROUTINE_DESCRIPTION,
  PLAN_ROUTINE_TITLE,
  REDDIT_ROUTINE_DESCRIPTION,
  REDDIT_ROUTINE_TITLE,
  SKILLS,
} from "./skills.js";
import { SOCIAL_TOOLS } from "./tools.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.40.5",
  displayName: "Social",
  description:
    "Connect social accounts for PiB's own work or one CRM client at a time (Meta, LinkedIn, X, TikTok, YouTube, Pinterest, Reddit, Bluesky, Mastodon, Dribbble), draft posts, approve them (a team member by default; a client can approve on a link) and publish on schedule with retries. Inbox triage; Growth Lab. " +
    "OAuth redirect URI for every provider (shown on the Social page): <publicBaseUrl>/_plugins/<plugin installation id>/ui/oauth-callback.html",
  author: "Partners in Biz",
  categories: ["connector", "automation", "ui"],
  instanceConfigSchema: buildInstanceConfigSchema(),
  capabilities: [
    "companies.read",
    "access.members.read",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "agent.tools.register",
    "skills.managed",
    "agents.managed",
    "agents.read",
    "projects.managed",
    "routines.managed",
    "authorization.grants.read",
    "authorization.grants.write",
    "projects.read",
    "issues.read",
    // PAR-22444: read the private issue this tool call's own run is bound to, for its attachments.
    "issues.read.run-bound-private",
    "issue.attachments.read",
    "issues.create",
    "issue.documents.write",
    "issues.update",
    "issues.wakeup",
    "issue.comments.create",
    "secrets.read-ref",
    "plugin.state.read",
    "plugin.state.write",
    "http.outbound",
    "jobs.schedule",
    // The nightly Gemini Decisions spend rollup (PAR-21483 T3b). Stop-first.
    "finance.events.create",
    "events.subscribe",
    "events.emit",
    "api.routes.register",
    "ui.page.register",
    "ui.sidebar.register",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  database: {
    namespaceSlug: "social",
    migrationsDir: "migrations",
    coreReadTables: ["heartbeat_runs"],
  },
  tools: SOCIAL_TOOLS,
  jobs: [
    { ...DECISIONS_ROLLUP_JOB },
    {
      jobKey: "publish-due",
      displayName: "Publish due posts",
      description: "Publishes scheduled posts to each destination, retrying failures after 1, 5, 15 and 60 minutes.",
      schedule: "*/5 * * * *",
    },
    {
      jobKey: "refresh-tokens",
      displayName: "Refresh account tokens",
      description: "Refreshes tokens that expire within 48 hours (10 days for long-lived Meta tokens) and flags accounts that need reconnecting.",
      schedule: "7 * * * *",
    },
    {
      jobKey: "collect-metrics",
      displayName: "Collect post metrics",
      description: "Snapshots engagement 1 hour, 24 hours, 7 days and 30 days after publishing, and rereads YouTube video visibility.",
      schedule: "12,42 * * * *",
    },
    {
      jobKey: "poll-inbox",
      displayName: "Poll social inbox",
      description: "Pulls comments on recent posts and mentions into the social inbox.",
      schedule: "3,18,33,48 * * * *",
    },
    {
      jobKey: "poll-rss",
      displayName: "Poll RSS feeds",
      description: "Turns new RSS/Atom items into draft posts for review.",
      schedule: "9,24,39,54 * * * *",
    },
    {
      jobKey: "scan-reddit",
      displayName: "Scan Reddit opportunities",
      description: "Every 4 hours: scans configured subreddits and keywords for each enabled per-scope Reddit Watch rule and queues matching threads.",
      schedule: "17 */4 * * *",
    },
    {
      jobKey: "score-posts",
      displayName: "Score posts (Growth Lab)",
      description: "Scores each post's 7-day engagement against the account's trailing 30-day median and tags post features (in code, plus one Jev call per post when a key is set).",
      schedule: "25 3 * * *",
    },
    {
      jobKey: "measure-experiments",
      displayName: "Measure experiments (Growth Lab)",
      description: "Measures running experiments once each arm has its 7-day scores (or after 21 days), updates the scoreboard and drafts playbook changes.",
      schedule: "50 3 * * *",
    },
    {
      jobKey: "redeliver",
      displayName: "Re-send leads to the CRM",
      description: "Re-sends inbox leads the CRM has not answered yet (lead.captured.result), with backoff, for about three days.",
      schedule: "*/10 * * * *",
    },
    {
      jobKey: "client-answers",
      displayName: "Apply client approvals",
      description: "Applies what clients answered on their approval links: records the verdict, comments on the post's review issue, wakes the Social agent and approves the post when the scope's sign-offs are in. Closes links that ran out unanswered.",
      schedule: "*/5 * * * *",
    },
  ],
  apiRoutes: [
    {
      routeKey: "oauth-complete",
      method: "POST",
      path: "/oauth/complete",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      // Read by the CRM client workspace: ?companyId=&kind=company|contact&id=<crm id>.
      routeKey: "client-summary",
      method: "GET",
      path: "/client-summary",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    // Read by the Setup plugin: this company's setup checklist (kit SetupStatus).
    { ...SETUP_STATUS_ROUTE },
    // Read by the Cockpit plugin: this company's Social snapshot (kit CockpitSnapshot).
    { ...COCKPIT_ROUTE },
  ],
  // Kept so agents activated before hiring moved to tasks are still found
  // (ctx.agents.managed.get). New agents are hired through a task (src/hire.ts);
  // the plugin never calls managed.reconcile.
  agents: [
    {
      agentKey: SOCIAL_AGENT_KEY,
      displayName: SOCIAL_AGENT_NAME,
      role: "general",
      title: SOCIAL_AGENT_NAME,
      icon: SOCIAL_AGENT_ICON,
      capabilities: SOCIAL_AGENT_CAPABILITIES,
      adapterType: "hermes_local",
      adapterPreference: SOCIAL_HIRE_ROLE.adapterPreference,
      adapterConfig: {
        paperclipSkillSync: { desiredSkills: DESIRED_SKILLS },
      },
      permissions: { pluginTools: [PLUGIN_ID, "partnersinbiz.crm", "partnersinbiz.studio"] },
      status: "paused",
      budgetMonthlyCents: 0,
      // One AGENTS.md for every Social agent: the hire's (never materialised by this plugin; kept for the host's drift check).
      instructions: { entryFile: "AGENTS.md", content: withMemoryInstruction(SOCIAL_HIRE_INSTRUCTIONS) },
    },
  ],
  projects: [
    {
      projectKey: SOCIAL_PROJECT_KEY,
      displayName: "Social",
      description: "Social publishing work: failed posts, account reconnects, inbox replies, Growth Lab approvals and the weekly review routine.",
      status: "in_progress",
      color: "#db2777",
    },
  ],
  routines: [
    {
      routineKey: PLAN_ROUTINE_KEY,
      title: PLAN_ROUTINE_TITLE,
      description: PLAN_ROUTINE_DESCRIPTION,
      // Ships on: it is the agent's own weekly planning (drafts still need a person's approval).
      status: "active",
      priority: "medium",
      assigneeRef: { resourceKind: "agent", resourceKey: SOCIAL_AGENT_KEY },
      projectRef: { resourceKind: "project", resourceKey: SOCIAL_PROJECT_KEY },
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        {
          kind: "schedule",
          label: "Mondays 07:00",
          enabled: true,
          cronExpression: "0 7 * * 1",
          timezone: DEFAULT_TIMEZONE,
          signingMode: null,
          replayWindowSec: null,
        },
      ],
      // No issueTemplate (see PLAN_ROUTINE_KEY): the host's own routine origin is what its dispatch and the Routines page expect.
    },
    {
      routineKey: REDDIT_ROUTINE_KEY,
      title: REDDIT_ROUTINE_TITLE,
      description: REDDIT_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "medium",
      assigneeRef: { resourceKind: "agent", resourceKey: SOCIAL_AGENT_KEY },
      projectRef: { resourceKind: "project", resourceKey: SOCIAL_PROJECT_KEY },
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        {
          kind: "schedule",
          label: "Daily 08:00",
          enabled: true,
          cronExpression: "0 8 * * *",
          timezone: DEFAULT_TIMEZONE,
          signingMode: null,
          replayWindowSec: null,
        },
      ],
    },
    {
      routineKey: FEATURE_VIDEO_ROUTINE_KEY,
      title: FEATURE_VIDEO_ROUTINE_TITLE,
      description: FEATURE_VIDEO_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "medium",
      assigneeRef: { resourceKind: "agent", resourceKey: SOCIAL_AGENT_KEY },
      projectRef: { resourceKind: "project", resourceKey: SOCIAL_PROJECT_KEY },
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        {
          kind: "schedule",
          label: "Mon & Thu 10:00",
          enabled: true,
          cronExpression: "0 10 * * 1,4",
          timezone: DEFAULT_TIMEZONE,
          signingMode: null,
          replayWindowSec: null,
        },
      ],
    },
  ],
  skills: [...SKILLS, ...PIB_ONLY_SKILLS].map((skill) => ({
    skillKey: skill.skillKey,
    displayName: skill.displayName,
    slug: skill.slug,
    description: skill.description,
    markdown: skill.markdown,
    files: skill.files,
  })),
  ui: {
    slots: [
      { type: "page", id: "social-page", displayName: "Social", exportName: "SocialPage", routePath: "social" },
      { type: "page", id: "my-social-page", displayName: "My Social", exportName: "MySocialPage", routePath: "mysocial" },
      { type: "sidebar", id: "social-sidebar", displayName: "Social", exportName: "SocialSidebar", order: 41 },
      // Planning Canvas (PAR-14389 C.2): the card of a Social post; the worker answers canvas.cards.* for it.
      { type: "canvasNode", id: POST_CARD_SLOT, displayName: "Social post", exportName: "SocialPostCard", entityCard: { kind: POST_CARD_SLOT, search: true, related: true } },
    ],
  },
};

export { PIB_ONLY_SKILLS };
export default manifest;
