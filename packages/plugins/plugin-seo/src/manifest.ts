import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { COCKPIT_ROUTE, DECISIONS_ROLLUP_JOB, SETUP_STATUS_ROUTE } from "@partnersinbiz/pib-plugin-kit";
import { instanceConfigSchema } from "./config.js";
import {
  AGENT_CAPABILITIES,
  AGENT_DISPLAY_NAME,
  AGENT_KEY,
  COMPETITOR_ROUTINE_KEY,
  DAILY_JOB_KEY,
  PREVIEW_JOB_KEY,
  DAILY_ROUTINE_KEY,
  PROJECT_KEY,
  SCOUT_ROUTINE_KEY,
  SKILL_CANONICAL_KEY,
  WEEKLY_JOB_KEY,
  WEEKLY_ROUTINE_KEY,
} from "./constants.js";
import { PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";
import { PIB_ONLY_SKILL_DECLARATIONS, SKILLS } from "./skills.js";
import { SEO_TOOLS, GROWTH_TOOLS } from "./tools.js";

export const AGENT_INSTRUCTIONS = `# SEO Specialist — Partners in Biz

You run 90-day SEO sprints for Partners in Biz's own sites and for its clients (one sprint per site). A client is a CRM company or a CRM contact (sole trader); a sprint without a client is PiB's own. Your skill **pib-seo-sprint** holds the operating procedure, the playbook for every task and the tool reference. Read it before your first run and follow it.

How work reaches you:
- The SEO plugin opens a Paperclip issue for every sprint task on the day it is due (a sub-issue of "SEO sprint: <site> (<client>)" in the SEO project) and wakes you for the ones assigned to you. The description has the goal, steps, tools and definition of done, plus the sprintId and taskId.
- The "Run today's SEO" routine asks you to sweep every active sprint; "Weekly SEO review" asks you to review optimization proposals.

Non-negotiables:
- Run the sprint end to end yourself. Code and content tasks open in the site's repo project: branch, PR, checks, preview verification, and merge SEO-scope changes when \`check-change-scope\` says merge. Search Console runs through the service account (\`gsc-verification-token\` → repo → \`gsc-verify-site\`), crawling through \`request-indexing\`, Bing through its API.
- A person is only for a true one-time grant or judgement. Those go on the sprint's weekly **Needs you** issue (\`block-task\` / \`needs-you-add\`) with exact steps, links and copy-ready text — never "ask the owner to connect it". Anything not about one sprint: \`partnersinbiz.cockpit:ask-owner\`, never a plain comment.
- The Social agent owns repurposing: mark pages live (Social is told once they answer 200) and link its drafts with \`link-social-post\`.
- Read the sprint's learned playbook (\`get-playbook\`) before working its tasks and follow it; turn measured wins and losses into playbook proposals.
- Use the \`partnersinbiz.seo\` tools for every record. Close tasks with \`complete-task\` and real evidence (PR, commit, check output).
- Never invent rankings, volumes, DR, traffic numbers, GA4 figures, or AI answers: record only what a tool returned or you obtained with a tool of yours (record-ai-mentions needs the evidence). Google Business Profile numbers (\`record-gbp-snapshot\`) are what the profile shows, read by you, a person or the client: business facts only, never reviewer names or review texts.
- AI search (GEO) is on by default for new sprints (a person can switch it off); Google Analytics (GA4) and page groups are off until a person switches them on for a sprint (today and get-switches show it). Never call the tools of an extra that is off for the sprint, or work their tasks, on a sprint where they are off, and never try to switch one on.
- A sprint can be on manual pacing (today and get-sprint show pacing, and a line in next): then no plan task opens until a person starts its week, so work only what is open, never call start-tasks-now there, and expect the weekly proposals and the data work to carry on as usual.
- A task that was split into page groups (child issues): work only the group issue you are given; the parent is completed after the last group.
- Keep each sprint in its scope: pass the sprint's \`client\` on, and never reuse one client's data, copy or accounts for another client or for PiB's own sites.
- In safe autopilot, anything that publishes, sends or changes the live site on a sign-off task goes to the owner for approval first.
- Post a digest on each sprint root issue you worked (\`post-digest\`).
`;

const DAILY_ROUTINE_DESCRIPTION = `Run today's SEO work across every active sprint.

Procedure:
1. Call partnersinbiz.seo:today with no sprintId. It lists every active sprint with due, in-progress and blocked tasks (with issue ids), proposals, integration status and next steps.
2. For each sprint, in order of the oldest due week: call partnersinbiz.seo:get-playbook (sprintId) and follow its rules, then work the agent tasks assigned to you using each issue's playbook (skill pib-seo-sprint, references/outrank-90.md). Finish in-progress tasks before starting new ones. A task split into page groups (today shows pageGroups): work the open group issue, never the parent's pages. The extras (AI search, Google Analytics, page groups) are off unless today shows them on for that sprint (switches): leave them alone where they are off.
3. Close each finished task with partnersinbiz.seo:complete-task (summary, PR/commit links, check output). Only for a true one-time grant or judgement call partnersinbiz.seo:block-task with a precise humanAsk (review: true for sign-off); it lands on the sprint's weekly Needs you issue. Do not redo tasks already waiting there.
4. Follow each sprint's next steps from today: verify Search Console yourself with the service account, link the site repo if you know its project (link-site), request indexing, set up Bing. Items already on Needs you close on their own once done.
5. Never invent numbers. Positions update automatically from GSC each morning.
6. For each sprint you touched, call partnersinbiz.seo:post-digest once, under 1,000 characters: what moved (real numbers) and what waits on whom.
7. Close this routine issue with a one-line summary per sprint.`;

const WEEKLY_ROUTINE_DESCRIPTION = `Weekly SEO review across active sprints (the seo-weekly job ran the detectors at 07:00 SAST, including keyword cannibalization, content decay, INP regressions and AI visibility drops).

Procedure:
1. partnersinbiz.seo:list-sprints status active (and compounding).
2. For each sprint: partnersinbiz.seo:list-optimizations status proposed, then partnersinbiz.seo:detect-signals (propose false) for context.
3. Check each proposal's evidence yourself (gsc-query, crawler-sim, run-pagespeed, internal-link-audit, list-keywords). Comment your recommendation (approve / reject and why) on the proposal's approval issue.
4. Approve with partnersinbiz.seo:approve-optimization only when the sprint's autopilot is full; otherwise leave the decision to the owner.
5. Numbers beyond Google rankings: detect-signals returns numbers (organic traffic and key events from GA4, AI-search readiness, cannibalization, decay and AI visibility drops).
   - GA4: only for a sprint with Google Analytics switched on (today shows switches.ga4) and connected, call partnersinbiz.seo:list-ga4-summary and put in the digest the organic sessions with the change on the week before, the key events and the share that landed on the sprint's pages; quote only what the tools return. Skip this for a sprint where it is off: never call connect-ga4 there.
   - Bing & AI citations: when Bing is connected, call partnersinbiz.seo:bing-report to review Bing organic impressions/clicks and any recorded Bing AI Performance grounding queries.
   - GEO & Topical Map: only when AI search is switched on (switches.geo), check partnersinbiz.seo:list-ai-mentions (and run partnersinbiz.seo:probe-ai-visibility if search-grounded API keys are configured); when a topical map exists (partnersinbiz.seo:get-topical-map), run partnersinbiz.seo:audit-topical-map to catch missing Core/Outer pages or missing Outer->Core links.
6. Review measured optimizations (list-optimizations status measured, measured 28 days after deployment) and note wins and losses in a post-digest on the sprint root issue. Each win or loss has a drafted playbook change: propose a clearer rule with partnersinbiz.seo:propose-playbook-change when one fits, and keep or discard pending changes with decide-playbook-change only when autopilot is full.
7. Close this routine issue with a summary: proposals per sprint, your recommendations, results measured this week.`;

const COMPETITOR_ROUTINE_DESCRIPTION = `Weekly competitor watch across active sprints with Growth Scout switched on.

Procedure:
1. Call partnersinbiz.seo:list-sprints (status active and compounding) and partnersinbiz.seo:get-switches. Work ONLY sprints where switches.growthScout is true.
2. For each qualifying sprint (strictly within its own client scope): call partnersinbiz.seo:get-sprint to read its configured competitors list. Skip sprints with no competitors configured.
3. Inspect each competitor's blog, changelog and key landing pages for meaningful new moves (new comparison/alternative pages, new product surfaces/integrations/app store listings, new keyword clusters). Never invent moves.
4. When a concrete move matters: record 1–2 counter-ideas with partnersinbiz.seo:record-scout-ideas (kind "competitor_response", backed by sourceUrls), then send ONE summary card with partnersinbiz.cockpit:ask-owner (kind "decision", options to build top counter-page, defer, or ignore).
5. Close this routine issue with a one-line summary per sprint checked.`;

const SCOUT_ROUTINE_DESCRIPTION = `Weekday morning trend page & free-tool scout across active sprints with Growth Scout switched on.

Procedure:
1. Call partnersinbiz.seo:list-sprints (status active and compounding) and partnersinbiz.seo:get-switches. Work ONLY sprints where switches.growthScout is true. (If more than 3 sprints qualify, rotate by weekday so the owner gets concise morning picks.)
2. For each qualifying sprint (strictly within its client scope and its monthlyFocus from get-playbook):
   - Scan timely news, trends, autocomplete (discover-keywords) and recent rival mentions (list-ai-mentions when GEO is on).
   - Filter down to the best 3 concrete ideas: a timely trend/data page, a high-intent comparison/alternative page, and a free mini-tool/calculator/checker that people and AI assistants can link directly to.
   - Dedupe against list-content and list-scout-ideas.
   - Save them with partnersinbiz.seo:record-scout-ideas and present them as ONE Cockpit Decide card via partnersinbiz.cockpit:ask-owner (kind "decision", using the returned decideOptions). Store the decideAskId with update-scout-idea.
3. Do NOT build any idea until the owner approves it (unless the sprint's autopilot is full). When an approval arrives, build in the sprint's linked site repo following its changePolicy, mark content live once 200, and update the scout idea with liveUrl.
4. Close this routine issue with a one-line summary per sprint.`;

/** Skills only the instance's own company receives; the kit contract test skips them. */
export const PIB_ONLY_SKILLS = PIB_ONLY_SKILL_DECLARATIONS;

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "SEO",
  description: "90-day SEO sprints: the Outrank-90 plan as Paperclip issues, Search Console rankings, site checks, audits and an optimization loop, worked by an SEO Specialist agent hired through a normal Paperclip task. AI-search (GEO) audits, Google Analytics (GA4) numbers and page groups are extras a person switches on per sprint.",
  author: "Partners in Biz",
  categories: ["workspace", "automation"],
  instanceConfigSchema,
  capabilities: [
    "companies.read",
    "access.members.read",
    "issues.read",
    "issues.create",
    "issue.documents.write",
    "issues.update",
    "issues.wakeup",
    "issue.comments.create",
    "agents.read",
    "agents.managed",
    "projects.read",
    "project.workspaces.read",
    "projects.managed",
    "routines.managed",
    "skills.managed",
    "authorization.grants.read",
    "authorization.grants.write",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "agent.tools.register",
    "jobs.schedule",
    "events.subscribe",
    "events.emit",
    "finance.events.create", // PAR-21592: AI probe cost on the finance ledger. New capability: stop-first deploy.
    "api.routes.register",
    "http.outbound",
    "secrets.read-ref",
    "plugin.state.read",
    "plugin.state.write",
    "ui.page.register",
    "ui.sidebar.register",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  database: { namespaceSlug: "seo", migrationsDir: "migrations", coreReadTables: ["heartbeat_runs", "issue_comments"] },
  tools: [...SEO_TOOLS, ...GROWTH_TOOLS],
  jobs: [
    { ...DECISIONS_ROLLUP_JOB },
    {
      jobKey: DAILY_JOB_KEY,
      displayName: "Daily SEO run",
      description: "Hourly check; once per sprint per day after the configured local hour: sprint clock, Search Console/PageSpeed/Bing pulls, audit snapshots, due task issues, measurements, issue sync.",
      schedule: "5 * * * *",
    },
    {
      jobKey: PREVIEW_JOB_KEY,
      displayName: "Client preview answers",
      description: "Every 5 minutes: posts a client's Approve / Request changes answer from a preview link on the task's issue.",
      schedule: "*/5 * * * *",
    },
    {
      jobKey: WEEKLY_JOB_KEY,
      displayName: "Weekly SEO review",
      description: "Mondays 07:00 SAST: detectors, health, capped optimization proposals and one approval issue per sprint.",
      schedule: "0 5 * * 1",
    },
  ],
  apiRoutes: [
    {
      routeKey: "oauth-start",
      method: "GET",
      path: "/oauth/start",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "oauth-complete",
      method: "POST",
      path: "/oauth/complete",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      // Read by the CRM client workspace: `?companyId=&kind=company|contact&id=<crm id>`.
      routeKey: "client-summary",
      method: "GET",
      path: "/client-summary",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    // Read by the Setup plugin: this company's setup checklist (kit SetupStatus).
    { ...SETUP_STATUS_ROUTE },
    // Read by the Cockpit plugin: this company's SEO snapshot (kit CockpitSnapshot).
    { ...COCKPIT_ROUTE },
  ],
  // Kept so agents activated before hiring moved to tasks (host-managed) are
  // still found. New agents are hired through a task; see service/hire.ts.
  agents: [
    {
      agentKey: AGENT_KEY,
      displayName: AGENT_DISPLAY_NAME,
      role: "general",
      title: AGENT_DISPLAY_NAME,
      icon: "search",
      capabilities: AGENT_CAPABILITIES,
      adapterType: "hermes_local",
      adapterPreference: ["hermes_local", "claude_local"],
      adapterConfig: { paperclipSkillSync: { desiredSkills: [SKILL_CANONICAL_KEY] } },
      permissions: { pluginTools: [PLUGIN_ID, "partnersinbiz.social", "partnersinbiz.crm"] },
      status: "paused",
      budgetMonthlyCents: 0,
      instructions: { entryFile: "AGENTS.md", content: AGENT_INSTRUCTIONS },
    },
  ],
  projects: [
    {
      projectKey: PROJECT_KEY,
      displayName: "SEO",
      description: "90-day SEO sprints. Each sprint has a root issue; every due sprint task is a sub-issue.",
      status: "in_progress",
      color: "#16a34a",
    },
  ],
  // Shipped on: the routines are created (active, schedules on) only when an SEO agent is linked,
  // so the agent works every day without anyone starting it. A person can still pause them.
  routines: [
    {
      routineKey: DAILY_ROUTINE_KEY,
      title: "Run today's SEO",
      description: DAILY_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "medium",
      assigneeRef: { resourceKind: "agent", resourceKey: AGENT_KEY },
      projectRef: { resourceKind: "project", resourceKey: PROJECT_KEY },
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        { kind: "schedule", label: "Daily 06:30 SAST", enabled: true, cronExpression: "30 6 * * *", timezone: "Africa/Johannesburg", signingMode: null, replayWindowSec: null },
      ],
      // No issueTemplate.originId on purpose: the host files the run's issue as originKind "routine_execution" and later
      // looks the routine up by that originId as a uuid, so a string like "routine:seo-run-today" fails every dispatch.
      // Without it the host uses the routine's own id (as the Cockpit routines do). See service/routines.ts healRoutineTemplates.
    },
    {
      routineKey: WEEKLY_ROUTINE_KEY,
      title: "Weekly SEO review",
      description: WEEKLY_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "medium",
      assigneeRef: { resourceKind: "agent", resourceKey: AGENT_KEY },
      projectRef: { resourceKind: "project", resourceKey: PROJECT_KEY },
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        { kind: "schedule", label: "Mondays 07:00 SAST", enabled: true, cronExpression: "0 7 * * 1", timezone: "Africa/Johannesburg", signingMode: null, replayWindowSec: null },
      ],
    },
    {
      routineKey: COMPETITOR_ROUTINE_KEY,
      title: "Weekly competitor watch",
      description: COMPETITOR_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "medium",
      assigneeRef: { resourceKind: "agent", resourceKey: AGENT_KEY },
      projectRef: { resourceKind: "project", resourceKey: PROJECT_KEY },
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        { kind: "schedule", label: "Tuesdays 07:30 SAST", enabled: true, cronExpression: "30 7 * * 2", timezone: "Africa/Johannesburg", signingMode: null, replayWindowSec: null },
      ],
    },
    {
      routineKey: SCOUT_ROUTINE_KEY,
      title: "Weekday trend & free-tool scout",
      description: SCOUT_ROUTINE_DESCRIPTION,
      status: "active",
      priority: "medium",
      assigneeRef: { resourceKind: "agent", resourceKey: AGENT_KEY },
      projectRef: { resourceKind: "project", resourceKey: PROJECT_KEY },
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      triggers: [
        { kind: "schedule", label: "Weekdays 05:30 SAST", enabled: true, cronExpression: "30 5 * * 1-5", timezone: "Africa/Johannesburg", signingMode: null, replayWindowSec: null },
      ],
    },
  ],
  skills: [...SKILLS, ...PIB_ONLY_SKILLS],
  ui: {
    slots: [
      { type: "page", id: "seo-page", displayName: "SEO", exportName: "SeoPage", routePath: "seo" },
      { type: "sidebar", id: "seo-sidebar", displayName: "SEO", exportName: "SeoSidebar", order: 44 },
    ],
  },
};

export default manifest;
