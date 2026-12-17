/**
 * Agent tool declarations (exposed as `partnersinbiz.cockpit:<name>`). They
 * read the Cockpit projection and host records. Writes: `post-daily-brief`
 * (a comment on the week's Daily brief issue), `ask-owner` (a question to
 * the owner on the agent's issue) and `update-company-profile` (empty
 * fields only).
 */
import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { DECISION_PRESET_NAMES } from "@partnersinbiz/pib-plugin-kit";
import { ACCEPTANCE_TOOLS } from "./acceptance-tool-declarations.js";
import { ACCESS_TOOLS } from "./access-tool-declarations.js";
import { PAPER_TOOLS } from "./paper-tool-declarations.js";
import { ASK_KINDS, ASK_LIMITS, UNREADABLE_ISSUE_HINT } from "./ask-model.js";
import { HARD_STOPS } from "./decision-rights-model.js";
import { EVAL_TOOLS } from "./eval-tool-declarations.js";
import { MEMORY_TOOL_DECLARATIONS } from "./memory/declarations.js";
import { GROWTH_TOOLS } from "./growth-tool-declarations.js";
import { OPS_TOOLS } from "./ops-tool-declarations.js";
import { REVIEW_FINDING_TOOLS } from "./review-finding-declarations.js";
import { HARNESS_TOOLS } from "./harness-tool-declarations.js";
import { BANNED_WORDS_MAX, PROFILE_FIELDS } from "./profile-model.js";
import { POLICY_CLASSES } from "./owner-defaults-model.js";

function schema(required: string[], properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", required, properties, additionalProperties: false };
}

export const TOOL_NAMES = {
  brief: "company-brief",
  health: "health-issues",
  waiting: "waiting-on-owner",
  scorecards: "agent-scorecards",
  postBrief: "post-daily-brief",
  askOwner: "ask-owner",
  profile: "company-profile",
  updateProfile: "update-company-profile",
  repairsList: "repairs-list",
  governorState: "governor-state",
  watchdogFindings: "watchdog-findings",
  hostedUsageList: "hosted-usage-list",
  decide: "decide",
} as const;

const PROFILE_PROPERTIES: Record<string, JsonSchema> = Object.fromEntries(
  PROFILE_FIELDS.map((field) => [
    field.key,
    field.kind === "list"
      ? { type: "array", items: { type: "string", maxLength: field.max }, maxItems: BANNED_WORDS_MAX, description: `${field.label}: ${field.hint}` }
      : { type: "string", maxLength: field.max, description: `${field.label}: ${field.hint}` },
  ]),
);

export const COCKPIT_TOOLS: PluginToolDeclaration[] = [
  {
    name: TOOL_NAMES.brief,
    displayName: "Company brief",
    description:
      "Everything on the Cockpit in compact JSON: what waits on the owner (questions agents asked first, then money and legal, with links and why), asks (each open question with its age), stuckFlows (the 5 stages of the company graph where work is stuck, with who it waits on), unassigned (open issues nobody holds, older than a day), team (the agent in each role), improvements (open and overdue changes with the number each should move), goals (each company goal with where its number stands), system health (worst first, with fixes), KPIs by group, recent activity per agent, and every agent with status, last run, spend vs budget, notional spend, run time, retries, cost per finished issue and quality metrics. withheldForSafety counts snippets replaced with \"[text withheld for safety; open the link to read it]\" because they read like instructions to an AI: the item, its link and kind stay; say how many in the brief and open the link to read one. Start every operations review here.",
    parametersSchema: schema([], {
      windowHours: { type: "integer", description: "Activity window in hours (default 24; 168 for the weekly retro)", minimum: 1, maximum: 720 },
    }),
  },
  {
    name: TOOL_NAMES.health,
    displayName: "Health issues",
    description:
      "System health problems across every PiB plugin, worst first: failing jobs, stuck deliveries, expired connections, plugins not reporting, agents in error or at 80%+ of their budget. Each has detail, a link and what to do. When sections are unavailable (timed out), they are listed in degraded.",
    parametersSchema: schema([], {
      includeWarnings: { type: "boolean", description: "Include warnings as well as problems (default true)" },
    }),
  },
  {
    name: TOOL_NAMES.waiting,
    displayName: "Waiting on the owner",
    description:
      "What waits on a person right now, deduped: questions agents asked the owner first, then money, legal, grants, judgement, reviews (oldest first): approval issues, open Paperclip approvals, issues assigned to the owner, unassigned work, missing setup items. Check each one: if an agent could do it, hand it to that agent instead. When sections are unavailable (timed out), they are listed in degraded. withheldForSafety counts item texts withheld because they read like instructions to an AI (open the link to read them).",
    parametersSchema: schema([], {}),
  },
  {
    name: TOOL_NAMES.scorecards,
    displayName: "Agent scorecards",
    description:
      "One scorecard per agent: status, last run, runs and failed runs in the last 7 days, spend vs monthly budget (billed cents: always 0 on the flat Claude plan, so read the notional spend instead), and for the window the measures: notional USD, tokens, typical and slowest run time, retries, continuation wakes, why runs were cancelled, failures by code, finished issues and cost per finished issue; plus quality metrics the plugins report (rejections, corrections, failures). Use it for the weekly retro.",
    parametersSchema: schema([], {}),
  },
  {
    name: TOOL_NAMES.postBrief,
    displayName: "Post the daily brief",
    description:
      "Posts the daily brief as a comment on this week's pinned \"Daily brief\" issue (one issue per week, assigned to the owner; created on first use). Markdown: done yesterday, waiting on you (with links), risks, today's plan. Keep it short.",
    parametersSchema: schema(["body"], {
      body: { type: "string", description: "The brief in markdown (max 8000 characters)" },
    }),
  },
  {
    name: TOOL_NAMES.askOwner,
    displayName: "Ask the owner",
    description:
      `Ask the owner. ONLY the six hard stops reach the owner: (1) a client's site or app going to main or live, or a production database change; (2) a spend over R500, a new subscription, or any quote, invoice or price; (3) a login, key or account only the owner holds, or their hands on a device; (4) legal text, or a message that commits the company to a client; (5) a new app version going public in a store; (6) deleting client or production data with no way back. Anything else is not the owner's to decide: where the company has set deciding seats the tool hands your question to the seat for its class at once (the result names the seat and the Decision issue; you are woken when it is closed) and nothing reaches the owner. Once per issue; asking again updates the question. A hard stop goes to the owner (in review), reaches them in the one daily digest at 16:00 and in the Cockpit's Waiting on you, and comes back to you with the answer (you are woken on it). Every question needs a link to the exact screen where the owner acts (for a plain decision, the issue itself), and a grant needs the steps. Put your recommended option first: a decision or info question that is not a hard stop applies it by itself after 24 hours with no reply, and says so on the issue. With effect, a yes also does the thing and checks it before you are woken. Not for sending, publishing or paying: those go through the module's approval tool. The Cockpit cannot read a private task, so an issue it cannot read is refused as not found. ${UNREADABLE_ISSUE_HINT} Returns askId, the issue link and what happens next.`,
    parametersSchema: schema(["issueId", "question", "why", "kind"], {
      issueId: { type: "string", description: "The issue you are working on, which waits for the answer (id or identifier, e.g. PIB-23)." },
      question: { type: "string", maxLength: ASK_LIMITS.question, description: `One clear question (at most ${ASK_LIMITS.question} characters).` },
      options: { type: "array", items: { type: "string", maxLength: ASK_LIMITS.optionChars }, maxItems: ASK_LIMITS.options, description: `Up to ${ASK_LIMITS.options} choices, your recommendation first. Omit for an open question.` },
      why: { type: "string", maxLength: ASK_LIMITS.why, description: `Why it matters and what waits on it (at most ${ASK_LIMITS.why} characters).` },
      kind: { type: "string", enum: [...ASK_KINDS], description: "decision (a judgement call), grant (a login, key or DNS record only they can give), money, legal, or info (a fact only they know)." },
      links: {
        type: "array",
        maxItems: ASK_LIMITS.links,
        description: "Where to act or read: Paperclip paths (/PIB/issues/PIB-3, /PIB/social?client=company:<id>&tab=accounts) or https addresses.",
        items: {
          type: "object",
          required: ["label", "href"],
          additionalProperties: false,
          properties: {
            label: { type: "string", maxLength: ASK_LIMITS.linkLabel, description: "What the link opens, e.g. \"Connect Instagram\"." },
            href: { type: "string", maxLength: ASK_LIMITS.linkHref, description: "A Paperclip path or an https address." },
          },
        },
      },
      steps: { type: "array", items: { type: "string", maxLength: ASK_LIMITS.stepChars }, maxItems: ASK_LIMITS.steps, description: `Exact steps for anything they must do themselves, in order (up to ${ASK_LIMITS.steps}).` },
      client: { type: "string", pattern: "^(company|contact):[A-Za-z0-9_-]{1,128}$", description: "The client it is about: \"company:<crm id>\" or \"contact:<crm id>\". Omit for own work." },
      dueBy: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "When you need the answer by, YYYY-MM-DD." },
      defaultAfterHours: { type: "integer", minimum: 1, description: "Hours to wait before applying the default answer (must be 1 or higher). Left out, a question that is not a hard stop uses 24." },
      recommended: { type: "string", description: "The recommended answer (must be one of the options). Left out, the first option is the recommended one." },
      policyClass: { type: "string", enum: [...POLICY_CLASSES], description: "The policy class for auto-answering the question." },
      hardStop: { type: "string", enum: Object.keys(HARD_STOPS), description: "Which of the six hard stops this is, when it is one: client-production, money, logins, legal, store-release or data-delete. It then waits for the owner however long it takes and never answers itself. Leave it out when it is none of them." },
      effect: {
        type: "object",
        description: "What the system does when the owner says yes to your FIRST option, so a grant takes effect and is checked (not just answered). Only for kind grant or decision, and only an effect a skill or the Setup checklist names (for example mailbox.delegate, cockpit.grant-memory-tools). The owner sees exactly what it will do. After the answer you are woken with what happened: do not ask again.",
        required: ["key"],
        additionalProperties: false,
        properties: {
          key: { type: "string", maxLength: 60, description: "The effect: \"<plugin>.<action>\", e.g. mailbox.delegate." },
          params: { type: "object", description: "Plain values the effect needs (text, numbers, true/false), e.g. {\"accountId\": \"...\", \"scope\": \"read+draft\"}. The handler re-checks them: anything it does not accept is refused." },
        },
      },
    }),
  },
  {
    name: TOOL_NAMES.profile,
    displayName: "Company profile",
    description:
      "The company's own profile: legal and trading name, VAT number, address, website, booking link, sender name and email, what we sell, audience, brand voice and banned words, and the brand kit for own work (tagline, main, second and accent colour, fonts, logo address, visual style). Read it before writing or making anything in the company's name (posts, images, video, emails, invoices, replies). For a client's details use the CRM's client profile. Returns the profile, the missing fields and the page where the owner edits it.",
    parametersSchema: schema([], {}),
  },
  {
    name: TOOL_NAMES.updateProfile,
    displayName: "Fill in the company profile",
    description:
      "Fill EMPTY fields of the company profile from what you found (the website, past work). For the brand kit fields, read our own website first with partnersinbiz.crm:extract-brand-from-site (pass url, no client) and save the colours, fonts and logo address it finds here. Fields that already have a value are kept, except for PiB (the CEO seat), who may overwrite them; the old value is kept in history. Any other agent that needs a set value changed asks PiB in an issue and quotes the new value. What we sell: never prices; quoted after a call. Returns which fields were filled, overwritten or kept, and why.",
    parametersSchema: schema([], {
      ...PROFILE_PROPERTIES,
      issueId: { type: "string", description: "The issue you are working on, for the record (optional)." },
    }),
  },
  {
    name: TOOL_NAMES.repairsList,
    displayName: "Repairs list",
    description:
      "List system repairs recorded by the Cockpit: what issues were detected and fixed. Optional filters by kind and/or since timestamp. Results ordered newest first, limit capped at 100.",
    parametersSchema: schema([], {
      kind: { type: "string", description: "Filter by repair kind (optional), e.g. 'governor'." },
      since: { type: "string", description: "Filter by timestamp (ISO 8601, optional), e.g. '2026-10-20T00:00:00Z'." },
      limit: { type: "integer", description: "Number of results (default 50, capped at 100)." },
    }),
  },
  {
    name: TOOL_NAMES.governorState,
    displayName: "Governor state",
    description:
      "Read the governor's current state: which agents are paused and when they will resume. Returns null if the governor has not paused agents yet.",
    parametersSchema: schema([], {}),
  },
  {
    name: TOOL_NAMES.watchdogFindings,
    displayName: "Watchdog findings",
    description:
      "List open watchdog findings: task issues that are not done or cancelled. Each has an identifier, title, first 500 characters of description (redacted for secrets), and the check type (chain_idle, orphan_blocker, or null if unknown). Limit capped at 100.",
    parametersSchema: schema([], {
      limit: { type: "integer", description: "Number of results (default 50, capped at 100)." },
    }),
  },
  {
    name: TOOL_NAMES.hostedUsageList,
    displayName: "Hosted usage list",
    description:
      "Owner company only: per hosted company and month, the runs, notional spend (USD), done issues and agents, newest month first. Counts and cost only. Any other company gets allowed: false and no rows.",
    parametersSchema: schema([], {
      fromMonth: { type: "string", description: "First month to include, YYYY-MM (optional, default five months back)." },
      toMonth: { type: "string", description: "Last month to include, YYYY-MM (optional, default this month)." },
    }),
  },
  {
    name: TOOL_NAMES.decide,
    displayName: "Gemini Decisions (fast multimodal QA & classification)",
    description:
      "Fast, calibrated yes/no (noul), choice, and rubric score decisions powered by Google Gemini Decisions API (gemini-decision-1, $0 output tokens). Supports text plus native multimodal video, images, audio, and PDFs in one forward pass. Use a built-in QA preset (video-qa, image-qa, ad-compliance, screenshot-qa, pop-verify) and/or custom questions to filter spam, catch video/image defects, verify PDFs/POPs, or grade screenshots without burning frontier tokens.",
    parametersSchema: schema([], {
      text: { type: "string", description: "Optional text context, brief, prompt, or serialized JSON to evaluate alongside or without media." },
      media: {
        type: "array",
        maxItems: 4,
        description: "Optional multimodal items (up to 4): video, image, audio, or PDF as base64 data or a public https:// URI.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["mimeType"],
          properties: {
            mimeType: { type: "string", description: "Real MIME type: video/mp4, video/mov, image/png, image/jpeg, image/webp, audio/mp3, audio/wav, application/pdf, etc." },
            data: { type: "string", description: "Base64-encoded bytes (up to 20 MB)." },
            uri: { type: "string", description: "Public or signed https:// URL (up to 15 MB)." },
            resolution: { type: "string", enum: ["low", "medium", "high"], description: "Optional visual resolution for image/video." },
          },
        },
      },
      preset: {
        type: "string",
        enum: [...DECISION_PRESET_NAMES],
        description: "Optional calibrated QA rubric preset: video-qa, image-qa, ad-compliance, screenshot-qa, or pop-verify. Returns a pass/warn/fail qa summary plus per-check probabilities.",
      },
      questions: {
        type: "object",
        description: "Optional custom questions keyed by name (up to 50), each with { type: 'noul' | 'choice' | 'score', instructions, criteria? }. Merged with preset when both are given.",
      },
    }),
  },
  ...MEMORY_TOOL_DECLARATIONS,
  ...OPS_TOOLS,
  ...GROWTH_TOOLS,
  ...ACCEPTANCE_TOOLS,
  ...EVAL_TOOLS,
  ...REVIEW_FINDING_TOOLS,
  ...ACCESS_TOOLS,
  ...PAPER_TOOLS,
  ...HARNESS_TOOLS,
];
