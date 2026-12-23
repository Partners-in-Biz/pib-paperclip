/**
 * Keys shared by the worker and the page (no node imports).
 */
import { COCKPIT_PLUGIN } from "@partnersinbiz/pib-plugin-kit/cockpit";

export const PLUGIN_KEY = COCKPIT_PLUGIN;
export const VERSION = "0.50.0";

export const JOBS = {
  reemitRoles: "reemit-roles",
  healthAlerts: "health-alerts",
  memoryUpkeep: "memory-upkeep",
  /** Daily: close-out reviews the events missed (a finished project, an epic that closed, a milestone of an evergreen project). */
  closeoutSweep: "closeout-sweep",
  /** Daily: re-measures improvements that are due, proposes the pinned tool facts that belong in a skill. */
  improvementsRecheck: "improvements-recheck",
  agentResearch: "agent-research",
  /** Daily: verifies the credentials it can reach (one cheap GET each) and settles the expiry alerts. */
  credentialsCheck: "credentials-check",
  /** Mondays, before the Weekly retro: one business review issue comparing the goals' actuals to their targets. */
  businessReview: "business-review",
  /** 1st of the month: one report issue per company with the previous month's revert rate, first-pass rate and build vs verify spend per repo (PAR-16633). */
  verificationMonth: "verification-month-report",
  /** 1st of the month, 05:00 UTC: one cost-per-project report issue per company for the month that just ended, CSV on Drive (PAR-21588). */
  costReportMonth: "cost-report-month",
  /** Nightly: one acceptance request for the Acceptance agent (the canary journeys), for companies that staffed one. */
  acceptanceNightly: "acceptance-nightly",
  /** Every 15 minutes: pauses agents when quota failures breach thresholds, resumes when safe. */
  governor: "governor",
  /** Every night at 04:00 UTC (06:00 SAST): sends one digest push "N items waited overnight" for each company, collapsing the deferred rows. */
  pushDigest: "push-digest",
  /** Every 15 minutes: sweeps asks with expired deadlines, applies standing policy or escalates to owner. */
  askDeadlines: "ask-deadlines",
  /** Daily at 02:30 UTC (04:30 SAST): one usage row per hosted company and month, written under the owner company. */
  hostedUsageRollup: "hosted-usage-rollup",
  /** Mondays 06:30 SAST: one growth review issue per scope owner and one hand-off per channel agent. */
  growthReview: "growth-review",
  /** Every minute: one critical push per identity per episode when a task waits on a browser login (owner company, saved settings). */
  browserLoginPush: "browser-login-push",
} as const;

export const ROUTINES = {
  daily: "cockpit-daily-operations",
  weekly: "cockpit-weekly-retro",
} as const;

export const ROUTINE_TITLES: Record<(typeof ROUTINES)[keyof typeof ROUTINES], string> = {
  [ROUTINES.daily]: "Daily operations review",
  [ROUTINES.weekly]: "Weekly retro",
};

export const ROLE_KEYS = { operator: "operator", reviewer: "reviewer" } as const;
export type RoleKind = keyof typeof ROLE_KEYS;

export const SKILL_KEYS = { operator: "operator", reviewer: "reviewer", companyOs: "company-os", acceptance: "acceptance", decisions: "decisions", researcher: "researcher" } as const;
export const SKILL_SLUGS = { operator: "pib-operator", reviewer: "pib-reviewer", companyOs: "pib-company-os", acceptance: "pib-acceptance", researcher: "pib-researcher", decisions: "pib-decisions" } as const;

/** The upstream Paperclip operating skill (issues, comments, statuses, hand-offs); core skills are only added to CEO hires by default. */
export const PAPERCLIP_SKILL = { key: "paperclipai/paperclip/paperclip", slug: "paperclip" } as const;

/** Canonical key the host gives a plugin-managed skill: `plugin/<slug(pluginKey)>/<skillKey>`. */
export function canonicalSkillKey(pluginKey: string, skillKey: string): string {
  const slug = pluginKey.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "plugin";
  return `plugin/${slug}/${skillKey}`;
}

export const ORIGIN = {
  health: `plugin:${COCKPIT_PLUGIN}:health`,
  brief: `plugin:${COCKPIT_PLUGIN}:brief`,
  onboarding: `plugin:${COCKPIT_PLUGIN}:onboarding`,
  closeout: `plugin:${COCKPIT_PLUGIN}:closeout`,
  businessReview: `plugin:${COCKPIT_PLUGIN}:business-review`,
  verificationMonth: `plugin:${COCKPIT_PLUGIN}:verification-month`,
  costMonth: `plugin:${COCKPIT_PLUGIN}:cost-month`,
  ask: `plugin:${COCKPIT_PLUGIN}:ask`,
  setup: `plugin:${COCKPIT_PLUGIN}:setup`,
  /** Acceptance requests (the run's trigger issue) and the failures a run opens for the owning role. */
  acceptance: `plugin:${COCKPIT_PLUGIN}:acceptance`,
  routineFailure: `plugin:${COCKPIT_PLUGIN}:routine-failure`,
  growthReview: `plugin:${COCKPIT_PLUGIN}:growth-review`,
  autoresearch: `plugin:${COCKPIT_PLUGIN}:autoresearch`,
  /** A question routed to the seat that decides its class (decision rights): one open per asking issue. */
  decision: `plugin:${COCKPIT_PLUGIN}:decision`,
  /** A request for access that already exists (a tool grant, a stored secret), for the seat that decides access: one open per seat and thing. */
  access: `plugin:${COCKPIT_PLUGIN}:access`,
  /** The owner's one daily digest of everything that waits on them. */
  digest: `plugin:${COCKPIT_PLUGIN}:digest`,
  /** The Operator's task to write one edition of the Daily Paper: one per day and edition. */
  paper: `plugin:${COCKPIT_PLUGIN}:paper`,
} as const;

/**
 * Origin id prefixes of the issues the Cockpit opens for agents, one per kind
 * (`cockpit:onboarding:company:<id>`, `cockpit:health:<companyId>`). The
 * done-checks match on them.
 */
export const ORIGIN_ID = {
  onboarding: "cockpit:onboarding:",
  health: "cockpit:health:",
  /** `cockpit:closeout:<project or root issue id>:<period>` */
  closeout: "cockpit:closeout:",
  /** `cockpit:business-review:<companyId>:<week>` */
  businessReview: "cockpit:business-review:",
  /** `cockpit:verification-month:<companyId>:<YYYY-MM>` */
  verificationMonth: "cockpit:verification-month:",
  /** `cockpit:cost-month:<companyId>:<YYYY-MM>` */
  costMonth: "cockpit:cost-month:",
  /** `cockpit:ask:<kind>:<companyId>`: a question the Cockpit itself puts to the owner (a grant, a goal). */
  ask: "cockpit:ask:",
  /** `cockpit:acceptance:<request key>` (a request) and `cockpit:acceptance:fail:<run id>:<step id>` (a failed step). */
  acceptance: "cockpit:acceptance:",
  /** `cockpit:routine-failure:<routineKey>:<since>` for routine failures that need wake or escalation. */
  routineFailure: "cockpit:routine-failure:",
  /** `cockpit:growth-review:<companyId>:<week>:owner:<agent>` and `...:handoff:<agent>` */
  growthReview: "cockpit:growth-review:",
} as const;

/** The same kinds before 0.4.0 (no plugin part), still checked for issues opened then. */
export const LEGACY_ORIGIN_ID = {
  onboarding: "onboarding:",
  health: "health:",
} as const;

/** The Cockpit page tabs (`?tab=`). */
export const COCKPIT_TABS = { overview: "overview", paper: "paper", flows: "flows", profile: "profile", memory: "memory" } as const;
export const PROFILE_PATH = "/cockpit?tab=profile";

/** Budget use at or above this share of the monthly budget raises an alert. */
export const BUDGET_ALERT_RATIO = 0.8;
/** A plugin that is on but has not reported for this long is "not reporting". */
export const STALE_AFTER_MS = 3 * 60 * 60 * 1000;
/** A database backup older than this is flagged. */
export const BACKUP_STALE_HOURS = 3;

export const LOCAL_BOARD_USER_ID = "local-board";

/** A real board user id (not the local trusted placeholder), or null. */
export function assignableUser(userId: string | null | undefined): string | null {
  return userId && userId !== LOCAL_BOARD_USER_ID ? userId : null;
}
