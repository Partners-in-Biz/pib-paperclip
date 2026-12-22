/**
 * Cross-plugin contract (PAR-17088): every wake a route or action handler causes names who caused it.
 *
 * Core treats a `requestWakeup` with no actor as a plugin job and runs it as the standing agent service. A wake a
 * person's click or an agent's tool call caused must pass `actorUserId`, or `actorRunId` + `actorAgentId`. This scans
 * every plugin's source (and the kit's own, minus tests) with the kit lint and expects no unattributed wake.
 *
 * Run with `npx vitest run --config vitest.contract.config.ts`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findUnattributedWakes, findWakeSinks, type WakeActorFinding, type WakeSink } from "../src/lint/wake-actor.js";

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS_ROOT = path.resolve(KIT_ROOT, "..");

/**
 * Known, deliberate exceptions. Keep this empty: a wake a route or action handler causes must name its actor.
 * An entry names the file (relative to packages/plugins), the wake call and the reason it is a job and not a person's act.
 */
const ALLOWLIST: ReadonlyArray<{ file: string; call: string; reason: string }> = [
  // (none)
];

/**
 * PAR-17088 round 2: every wake sink in plugin source that names no actor, with the reason it names none. Keyed by
 * file (relative to packages/plugins), enclosing function and sink. A new wake that names no actor fails the build
 * until it passes its cause or is listed here with a reason; an entry whose sink is gone fails too (no stale rows).
 * Kinds: `job` (a timer, sweep, webhook or an external party: no person or run behind it), `passthrough` (a wrapper:
 * the cause rides in its input from its callers), `no-wake` (`wake: false`), `followup` (a person or a run may be
 * behind it, but core gives the plugin no run id for it: an agent's `issue.updated`).
 */
const UNATTRIBUTED: ReadonlyArray<{ file: string; fn: string; call: string; kind: "job" | "passthrough" | "no-wake" | "followup"; reason: string }> = [
  { file: "pib-plugin-kit/src/company.ts", fn: "<top>", call: "createWorkIssue", kind: "no-wake", reason: "growth host issue for the owner: wake:false" },
  { file: "pib-plugin-kit/src/done-checks.ts", fn: "routeToOperator", call: "wakeIssueWhenIdle", kind: "followup", reason: "agent-closed issue.updated carries no run id" },
  { file: "pib-plugin-kit/src/done-checks.ts", fn: "runDoneCheck", call: "wakeIssueWhenIdle", kind: "followup", reason: "agent-closed issue.updated carries no run id" },
  { file: "plugin-accounting/src/service/common.ts", fn: "<top>", call: "createWorkIssue", kind: "passthrough", reason: "openIssue wrapper: callers pass wakeActor in the input" },
  { file: "plugin-billing/src/costs.ts", fn: "<top>", call: "createWorkIssue", kind: "job", reason: "supplier bill drafted from an inbound email (external sender)" },
  { file: "plugin-campaigns/src/worker.ts", fn: "openIssue", call: "createWorkIssue", kind: "job", reason: "open-due-steps job" },
  { file: "plugin-cockpit/src/agent-research.ts", fn: "researchCompany", call: "createWorkIssue", kind: "job", reason: "weekly agent research job" },
  { file: "plugin-cockpit/src/bootstrap.ts", fn: "ensureSetupIssue", call: "createWorkIssue", kind: "no-wake", reason: "setup issue: wake:false" },
  { file: "plugin-cockpit/src/goals.ts", fn: "runBusinessReview", call: "createWorkIssue", kind: "job", reason: "weekly business review job" },
  { file: "plugin-cockpit/src/growth-review-run.ts", fn: "opened", call: "createWorkIssue", kind: "job", reason: "weekly growth review job" },
  { file: "plugin-cockpit/src/outward-gate.ts", fn: "reopenIssue", call: "wakeIssue", kind: "followup", reason: "agent-closed issue.updated carries no run id" },
  { file: "plugin-cockpit/src/pr-merge.ts", fn: "wakeReadyDependents", call: "requestWakeup", kind: "job", reason: "health job: a PR merged outside Paperclip" },
  { file: "plugin-cockpit/src/routine-failures.ts", fn: "routineFailureTick", call: "createWorkIssue", kind: "job", reason: "routine failure sweep (health job)" },
  { file: "plugin-cockpit/src/verification-month.ts", fn: "runVerificationReport", call: "createWorkIssue", kind: "job", reason: "monthly verification report job" },
  { file: "plugin-cockpit/src/cost-report-job.ts", fn: "runCostReport", call: "createWorkIssue", kind: "job", reason: "monthly project cost report job" },
  { file: "plugin-cockpit/src/watch.ts", fn: "applyReconciliation", call: "wakeIssue", kind: "job", reason: "execution reconciliation job; its runId names the failed run being reconciled, not a cause" },
  { file: "plugin-cockpit/src/webhooks/github-ci.ts", fn: "handleReview", call: "requestWakeup", kind: "job", reason: "GitHub review webhook (external)" },
  { file: "plugin-crm/src/handoffs.ts", fn: "handleQuoteAccepted", call: "createWorkIssue", kind: "job", reason: "the client accepted a quote (external)" },
  { file: "plugin-crm/src/sales.ts", fn: "openOnce", call: "createWorkIssue", kind: "job", reason: "hourly pipeline check" },
  { file: "plugin-crm/src/worker.ts", fn: "openIssue", call: "createWorkIssue", kind: "job", reason: "hourly sequence-step job" },
  { file: "plugin-mailbox/src/gmail/sync.ts", fn: "createReplyIssue", call: "createWorkIssue", kind: "job", reason: "Gmail sync; the input's actingUserId is the mailbox owner, whom the kit names as the cause" },
  { file: "plugin-mailbox/src/gmail/sync.ts", fn: "handleFollowUp", call: "wakeIssueWhenIdle", kind: "job", reason: "Gmail sync: new mail on a thread (external sender)" },
  { file: "plugin-mailbox/src/gmail/tokens.ts", fn: "markNeedsReconnect", call: "createWorkIssue", kind: "no-wake", reason: "reconnect issue: wake:false" },
  { file: "plugin-payroll/src/service/triggers.ts", fn: "openOnce", call: "createWorkIssue", kind: "job", reason: "monthly payroll trigger job" },
  { file: "plugin-seo/src/service/chunks.ts", fn: "syncChunk", call: "wakeIssue", kind: "followup", reason: "agent-closed issue.updated carries no run id; healChunks timer" },
  { file: "plugin-seo/src/service/issues.ts", fn: "<top>", call: "createWorkIssue", kind: "passthrough", reason: "openIssue wrapper: base.wakeActor from the caller; the retry is wake:false" },
  { file: "plugin-seo/src/service/preview.ts", fn: "deliverPreviewAnswers", call: "wakeIssue", kind: "job", reason: "the client answers by email (external)" },
  { file: "plugin-seo/src/service/preview.ts", fn: "nudgeStalledReviews", call: "wakeIssue", kind: "job", reason: "stalled preview sweep" },
  { file: "plugin-seo/src/service/preview.ts", fn: "reviveOrphanedChanges", call: "wakeIssue", kind: "job", reason: "sweep of pages sent back" },
  { file: "plugin-seo/src/service/preview.ts", fn: "refreshStalePreviews", call: "wakeIssue", kind: "job", reason: "stale preview sweep" },
  { file: "plugin-seo/src/service/tasks.ts", fn: "nudgeIdleAgentTasks", call: "requestWakeup", kind: "job", reason: "idle task sweep" },
  { file: "plugin-seo/src/service/tasks.ts", fn: "reclaimPersonHandOffs", call: "wakeIssue", kind: "job", reason: "hand-off reclaim sweep" },
  { file: "plugin-seo/src/service/upgrade.ts", fn: "upgradeSprintPlan", call: "requestWakeup", kind: "job", reason: "plan-upgrade job" },
  { file: "plugin-setup/src/drift-job.ts", fn: "<top>", call: "createWorkIssue", kind: "job", reason: "drift job" },
  { file: "plugin-social/src/readiness-escalation.ts", fn: "escalateScope", call: "wakeIssue", kind: "job", reason: "hourly readiness escalation: 24 h note on the Operator's own creator issue" },
  { file: "plugin-social/src/readiness-escalation.ts", fn: "pibIssue", call: "wakeIssue", kind: "job", reason: "hourly readiness escalation: new posts added to PiB's scope-day issue" },
  { file: "plugin-social/src/readiness-escalation.ts", fn: "retryWake", call: "wakeIssue", kind: "job", reason: "hourly readiness escalation: retry of a failed wake, then the Operator" },
  { file: "plugin-social/src/growth/ports.ts", fn: "socialApprovalIssues", call: "createWorkIssue", kind: "passthrough", reason: "growth port: the growth engine's input (wake:false today)" },
  { file: "plugin-social/src/issues.ts", fn: "<top>", call: "createWorkIssue", kind: "passthrough", reason: "createIssueSafely: wakeActor rides in the input; the retry is wake:false" },
  { file: "plugin-social/src/issues.ts", fn: "openPublishFailureIssue", call: "createWorkIssue", kind: "job", reason: "publish job failure" },
  { file: "plugin-social/src/issues.ts", fn: "openManualPostIssue", call: "createWorkIssue", kind: "job", reason: "publish job: a platform needs a manual post" },
  { file: "plugin-social/src/issues.ts", fn: "openReconnectIssue", call: "createWorkIssue", kind: "job", reason: "token refresh failed" },
  { file: "plugin-social/src/issues.ts", fn: "openPersonalScheduleIssue", call: "createWorkIssue", kind: "no-wake", reason: "owner task for a personal post: a person, wake:false" },
  { file: "plugin-studio/src/generation.ts", fn: "reportIfGroupDone", call: "requestWakeup", kind: "job", reason: "provider finish / poll / sweep job" },
];

/** Every `.ts` source under `dir`, recursively, skipping tests and declaration files. */
function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === "tests" || name === "test" || name === "dist") continue;
      out.push(...sourcesUnder(full));
      continue;
    }
    if (!name.endsWith(".ts") || name.endsWith(".d.ts") || /\.(test|spec)\.ts$/.test(name)) continue;
    out.push(full);
  }
  return out;
}

function handlerSourceFiles(): string[] {
  const pluginSrcs = readdirSync(PLUGINS_ROOT)
    .filter((name) => name.startsWith("plugin-") && statSync(path.join(PLUGINS_ROOT, name)).isDirectory())
    .map((name) => path.join(PLUGINS_ROOT, name, "src"))
    .filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory());
  return [...pluginSrcs.flatMap(sourcesUnder), ...sourcesUnder(path.join(KIT_ROOT, "src"))];
}

const HANDLER_REGISTRATION = /\bguard\.action\(|\bctx\.actions\.register\(|\bguard\.apiRoute\(|\bguard\.handleApiRequest\(|\bonApiRequest\b/;

describe("wake-actor contract (PAR-17088)", () => {
  const files = handlerSourceFiles();

  it("scans enough sources that it cannot pass vacuously", () => {
    // Every plugin's src plus the kit's: far more than 50 files. A scan that found fewer means the glob broke.
    expect(files.length).toBeGreaterThan(50);
    // And it really sees route/action handlers: a scan that finds none would also pass with zero findings.
    const handlerFiles = files.filter((file) => HANDLER_REGISTRATION.test(readFileSync(file, "utf8")));
    expect(handlerFiles.length).toBeGreaterThan(10);
  });

  it("finds no route or action wake that names no actor", () => {
    const findings: WakeActorFinding[] = [];
    for (const file of files) {
      const label = path.relative(PLUGINS_ROOT, file);
      findings.push(...findUnattributedWakes(readFileSync(file, "utf8"), label));
    }
    // `f.file` is the label given above: the path relative to packages/plugins.
    const allowed = (f: WakeActorFinding) => ALLOWLIST.some((a) => a.file === f.file && a.call === f.call);
    const open = findings.filter((f) => !allowed(f));
    const report = open.map((f) => `${f.file}:${f.line} ${f.call} in ${f.handler}: ${f.excerpt}`);
    expect(report).toEqual([]);
  });

  // PAR-17088 round 2: a helper with the person or the run in scope must pass it on.
  it("finds no wake in a helper that has a person or a run in scope and names no actor", () => {
    const listed = (f: WakeSink) => UNATTRIBUTED.some((a) => a.file === f.file && a.fn === f.fn && a.call === f.call);
    const open = files
      .flatMap((file) => findWakeSinks(readFileSync(file, "utf8"), path.relative(PLUGINS_ROOT, file)))
      .filter((s) => !s.attributed && s.scopeParam !== null && !listed(s));
    expect(open.map((s) => `${s.file}:${s.line} ${s.call} in ${s.fn} (${s.scopeParam} in scope): ${s.excerpt}`)).toEqual([]);
  });

  it("lists every wake that names no actor with its reason, and no stale entry", () => {
    const sinks = files.flatMap((file) => findWakeSinks(readFileSync(file, "utf8"), path.relative(PLUGINS_ROOT, file)));
    const unlisted = sinks
      .filter((s) => !s.attributed)
      .filter((s) => !UNATTRIBUTED.some((a) => a.file === s.file && a.fn === s.fn && a.call === s.call));
    expect(unlisted.map((s) => `${s.file}:${s.line} ${s.call} in ${s.fn}: ${s.excerpt}`)).toEqual([]);
    const stale = UNATTRIBUTED.filter((a) => !sinks.some((s) => !s.attributed && s.file === a.file && s.fn === a.fn && s.call === a.call));
    expect(stale).toEqual([]);
    for (const a of UNATTRIBUTED) expect(a.reason.length, `${a.file} ${a.fn}`).toBeGreaterThan(8);
  });
});
