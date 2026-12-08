/**
 * PAR-16197 T5a: the Google Business Profile tools. `record-gbp-snapshot` stores the numbers of one location on one day
 * (typed in by a person, the client or an agent: there is no API). `gbp-check` judges the newest snapshot of every location
 * with engine/gbp.ts and stores the findings (category `gbp`). Both are company-scoped through `requireSprint`; an agent's
 * call on a paused or archived sprint is refused before it gets here (held-tools.ts).
 */
import { randomUUID } from "node:crypto";
import type { CheckFinding } from "../checks/parse.js";
import * as db from "../db.js";
import {
  GBP_CATEGORY,
  GBP_MONTHLY_MIN_VERSION,
  GBP_RECORD_EVERY_DAYS,
  GBP_SOURCE,
  genericCategory,
  replySla,
  velocity,
  weakestProfile,
  websiteUrlCheck,
  type Velocity,
} from "../engine/gbp.js";
import { gbpRecordItem, gbpReviewsItem, monthlyGbpKeys } from "../engine/items.js";
import { isRunning } from "../engine/sprint.js";
import { daysBetween } from "../engine/time.js";
import { PLAN_TEMPLATE_IDS } from "../templates/plans.js";
import { recordCheckFindings } from "./checks.js";
import { actorId, isoDateParam, num, oneOf, reqStr, SeoError, str, strList, bool, type Actor, type CompanyInfo, type Env, type Params } from "./common.js";
import { assertWritable, requireSprint } from "./context.js";
import { addNeedsYou } from "./needs-you.js";

/** A single-location business records under this name. */
export const DEFAULT_LOCATION = "main";
const VELOCITY_DAYS = [30, 90] as const;

const today = (env: Env): string => env.now().toISOString().slice(0, 10);

/** The `record-gbp-snapshot` tool: one row per sprint, location and day (a second record that day replaces the numbers). */
export async function recordGbpSnapshotTool(env: Env, companyId: string, actor: Actor, params: Params): Promise<Record<string, unknown>> {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  // One spelling per place: "Sandton" and " sandton" are the same location.
  const location = (str(params, "location", { max: 120 }) ?? DEFAULT_LOCATION).replace(/\s+/g, " ").trim().toLowerCase();
  const recordedOn = isoDateParam(params, "recordedOn") ?? today(env);
  if (recordedOn > today(env)) throw new SeoError("recordedOn cannot be in the future.");
  const row = {
    primaryCategory: str(params, "primaryCategory", { max: 120 }) ?? null,
    websiteUrl: str(params, "websiteUrl", { max: 1000 }) ?? null,
    rating: num(params, "rating", { min: 0, max: 5 }) ?? null,
    reviewsTotal: num(params, "reviewsTotal", { min: 0, max: 10_000_000, integer: true }) ?? null,
    unrepliedOver48h: num(params, "unrepliedOver48h", { min: 0, max: 10_000_000, integer: true }) ?? null,
  };
  if (Object.values(row).every((v) => v === null)) {
    throw new SeoError("Pass at least one number or fact: reviewsTotal, rating, unrepliedOver48h, primaryCategory or websiteUrl.");
  }
  const source = oneOf(params, "source", db.GBP_SNAPSHOT_SOURCES) ?? (actor.kind === "agent" ? "agent" : "person");
  const written = await db.upsertGbpSnapshot(env.ctx.db, {
    id: randomUUID(),
    companyId,
    sprintId: sprint.id,
    location,
    recordedOn,
    ...row,
    source,
    recordedBy: actorId(actor),
  });
  if (written === 0) throw new SeoError("The snapshot was not saved.");
  return { sprintId: sprint.id, location, recordedOn, source, saved: true, next: "Run gbp-check to judge the profile." };
}

/** The velocity of one location's newest snapshot over about `days` days, from the snapshot recorded nearest that long before. */
async function locationVelocity(env: Env, companyId: string, sprintId: string, snap: db.GbpSnapshot, days: number): Promise<Velocity> {
  const base = await db.nearestGbpSnapshotBefore(env.ctx.db, companyId, sprintId, snap.location, snap.recordedOn, days);
  return velocity(base ? [snap, base] : [snap], days);
}

export interface GbpLocationReport {
  location: string;
  recordedOn: string;
  findings: string[];
  velocity: Record<string, Velocity>;
}

/** The `gbp-check` tool: judges the newest snapshot of every location of the sprint and stores the `gbp` findings. */
export async function gbpCheckTool(env: Env, companyId: string, params: Params): Promise<Record<string, unknown>> {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const sdb = env.ctx.db;
  const services = strList(params, "services", { max: 20, itemMax: 120 });
  const latest = await db.latestGbpSnapshots(sdb, companyId, sprint.id);
  const url = sprint.siteUrl;
  if (latest.length === 0) {
    const finding = "No Google Business Profile numbers are recorded for this sprint. Record them with record-gbp-snapshot (reviews total, rating, unreplied reviews, primary category, website link).";
    await recordCheckFindings(env, sprint, GBP_SOURCE, [{ category: GBP_CATEGORY, severity: "low", url, finding }], [{ category: GBP_CATEGORY, url }]);
    return { sprintId: sprint.id, locations: [], findings: [finding] };
  }
  const cityPages = await db.listKeyPagePreviews(sdb, companyId, sprint.id, ["area-pages"]);
  const multiLocation = bool(params, "multiLocation") ?? (latest.length > 1 || cityPages.length > 0);
  const findings: CheckFinding[] = [];
  const locations: GbpLocationReport[] = [];
  for (const snap of latest) {
    const label = `GBP "${snap.location}": `;
    const own: CheckFinding[] = [];
    const generic = genericCategory(snap.primaryCategory, services);
    if (generic) own.push({ category: GBP_CATEGORY, severity: "high", url, finding: label + generic.finding });
    // The website link is judged only once it was recorded: an old snapshot without it says nothing about the link.
    const website = snap.websiteUrl !== null ? websiteUrlCheck({ websiteUrl: snap.websiteUrl, siteUrl: sprint.siteUrl, multiLocation }) : null;
    if (website) own.push({ category: GBP_CATEGORY, severity: "medium", url, finding: label + website });
    const sla = replySla(snap);
    if (sla) own.push({ category: GBP_CATEGORY, severity: "medium", url, finding: label + sla });
    const v: Record<string, Velocity> = {};
    for (const days of VELOCITY_DAYS) v[`${days}d`] = await locationVelocity(env, companyId, sprint.id, snap, days);
    findings.push(...own);
    locations.push({ location: snap.location, recordedOn: snap.recordedOn, findings: own.map((f) => f.finding), velocity: v });
  }
  const stored = await recordCheckFindings(env, sprint, GBP_SOURCE, findings, [{ category: GBP_CATEGORY, url }]);
  return { sprintId: sprint.id, multiLocation, locations, findings: findings.map((f) => f.finding), ...stored };
}

/** The plans that have a Google Business Profile (the week-1 `w1-gbp-complete` task and the review engine). */
const GBP_PLAN_TEMPLATE_IDS: readonly string[] = [PLAN_TEMPLATE_IDS.local, PLAN_TEMPLATE_IDS.professional];

/**
 * PAR-16197 T5b: the monthly Google Business lines on the sprint's Needs you digest. Runs from the daily job and is idempotent
 * per sprint per month: a line whose key (`gbp-record:YYYY-MM`, `gbp-reviews:YYYY-MM`) is already on any recent digest, open or
 * done, is not raised again (a done line is not carried into the next week's digest, so the digests are the record).
 *
 * - Record line: when no snapshot is under GBP_RECORD_EVERY_DAYS days old.
 * - Review line: the weakest location (engine/gbp.ts `weakestProfile`) when at least one snapshot exists. Nothing is sent to
 *   anyone: a person or the client asks the customers.
 *
 * Only for sprints seeded from template version 5, on the local and professional plans (the ones with a Google Business Profile; every plan is template version 5, so the version alone does not say).
 */
export async function runMonthlyGbp(env: Env, info: CompanyInfo, sprint: db.Sprint): Promise<{ applies: boolean; added: string[] }> {
  if (sprint.templateVersion < GBP_MONTHLY_MIN_VERSION || !sprint.seededAt || !isRunning(sprint.status) || !GBP_PLAN_TEMPLATE_IDS.includes(sprint.templateId)) {
    return { applies: false, added: [] };
  }
  const keys = monthlyGbpKeys(info.today.slice(0, 7));
  const seen = new Set((await db.recentNeedsYouDigests(env.ctx.db, sprint.companyId, sprint.id, 8)).flatMap((d) => d.items.map((i) => i.key)));
  const latest = await db.latestGbpSnapshots(env.ctx.db, sprint.companyId, sprint.id);
  const added: string[] = [];
  const newest = latest.reduce<string | null>((best, s) => (best === null || s.recordedOn > best ? s.recordedOn : best), null);
  if (!seen.has(keys.record) && (newest === null || daysBetween(newest, info.today) >= GBP_RECORD_EVERY_DAYS)) {
    if ((await addNeedsYou(env, info, sprint, gbpRecordItem({ month: info.today.slice(0, 7), sprintId: sprint.id, lastOn: newest }))).added) added.push(keys.record);
  }
  if (!seen.has(keys.reviews) && latest.length > 0) {
    const stats = [];
    for (const snap of latest) {
      stats.push({
        location: snap.location,
        reviewsTotal: snap.reviewsTotal,
        rating: snap.rating,
        velocity30: await locationVelocity(env, sprint.companyId, sprint.id, snap, 30),
        velocity90: await locationVelocity(env, sprint.companyId, sprint.id, snap, 90),
      });
    }
    const weakest = weakestProfile(stats);
    if (weakest && (await addNeedsYou(env, info, sprint, gbpReviewsItem({ month: info.today.slice(0, 7), weakest, numbersFrom: newest }))).added) added.push(keys.reviews);
  }
  return { applies: true, added };
}
