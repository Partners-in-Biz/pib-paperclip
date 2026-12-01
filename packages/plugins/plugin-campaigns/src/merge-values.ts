/**
 * `set-campaign-merge-values` and `list-campaign-merge-values` (PAR-15826 plan rev 2): load and read back the
 * per-contact values of a campaign's own merge fields. Both are `edit` in the access table and closed to a limited
 * person; the caller's company owns the campaign (the worker resolves it with `requireCampaign` first).
 *
 * Every row is checked before anything is written; one bad row writes nothing. A draft takes any change (and its open
 * approval is cancelled). An active or paused campaign takes a new value any time, and a changed or removed one only for
 * a contact who has not been sent a step with the field yet (Q5). Values never go into the activity log, only counts.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { logCampaignActivity, type CampaignActor } from "./activity.js";
import { crmContactsByIds, deleteMergeValues, deleteMergeValuesNotIn, enrollmentsWithStatus, listSteps, mergeValueRows, upsertMergeValues } from "./db.js";
import { campaignAddress, CampaignError, type CampaignDraft, type CampaignStepDraft, type EnrollmentDraft } from "./domain.js";
import { customKeysOf, MERGE_MAX_ROWS, mergeKeyProblem, mergeValueProblem, rowsHash } from "./merge.js";
import { assertAgentMay } from "./mode-gates.js";
import { requiredString, stringList } from "./params.js";

export interface MergeRejection {
  /** Position in `rows`, or absent for an email in `remove` (or dropped by `replace`). */
  index?: number;
  email?: string;
  reason: string;
}

/**
 * True when this enrollment was already sent (or handed in a step issue) a step that uses the field. A finished one
 * got every step; a stopped one gets nothing more, so its value may change (the pause, stop, set, enroll-again path).
 */
export function sentField(enrollment: Pick<EnrollmentDraft, "status" | "stepPosition" | "sendingKey" | "openIssueId">, steps: CampaignStepDraft[], field: string): boolean {
  if (enrollment.status === "stopped") return false;
  return steps.some((step) => customKeysOf(step).includes(field)
    && (enrollment.status === "done" || step.position < enrollment.stepPosition || (step.position === enrollment.stepPosition && Boolean(enrollment.sendingKey || enrollment.openIssueId))));
}

const SENT_FIX =
  "This contact was already sent a step with this field, so the value is fixed. To give them a new one: pause-campaign if more people are affected, stop-enrollment for this contact, set the value, then a person enrolls them again with enroll-contact (on a running campaign; they start again at step 1).";

export async function setMergeValuesTool(
  ctx: PluginContext,
  companyId: string,
  campaign: CampaignDraft,
  params: Record<string, unknown>,
  actor: CampaignActor | null,
  invalidateApproval: (campaign: CampaignDraft, what: string) => Promise<boolean>,
) {
  if (campaign.status === "completed") throw new CampaignError("A completed campaign sends nothing more: its merge values cannot change.");
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  const field = requiredString(params, "field").trim().toLowerCase();
  const keyProblem = mergeKeyProblem(field);
  if (keyProblem) throw new CampaignError(`field: ${keyProblem}.`);
  const input = params.rows == null ? [] : params.rows;
  if (!Array.isArray(input)) throw new CampaignError("rows must be a list of { email, value }.");
  const remove = stringList(params, "remove").map((email) => email.trim().toLowerCase());
  const replace = params.replace === true;
  if (input.length + remove.length > MERGE_MAX_ROWS) throw new CampaignError(`At most ${MERGE_MAX_ROWS} rows per call; split the load.`);

  const rejected: MergeRejection[] = [];
  const rows: Array<{ email: string; value: string; index: number }> = [];
  const seen = new Set<string>();
  input.forEach((raw, index) => {
    const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const email = typeof row.email === "string" ? campaignAddress([row.email]) : null;
    const value = typeof row.value === "string" ? row.value.trim() : "";
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return void rejected.push({ index, reason: "email is not an email address" });
    if (seen.has(email)) return void rejected.push({ index, email, reason: "the same email is twice in rows" });
    seen.add(email);
    const problem = mergeValueProblem(value);
    if (problem) return void rejected.push({ index, email, reason: problem });
    rows.push({ email, value, index });
  });
  for (const email of remove) if (seen.has(email)) rejected.push({ email, reason: "the email is in rows and in remove" });

  const before = new Map((await mergeValueRows(ctx, companyId, campaign.id, field)).map((row) => [row.email, row.value]));
  const dropped = [...new Set([...remove.filter((email) => before.has(email)), ...(replace ? [...before.keys()].filter((email) => !seen.has(email)) : [])])];

  // Q5: on a launched campaign a value may change or go only while nobody was sent it.
  if (campaign.status !== "draft" && rejected.length === 0) {
    const changed = new Set([...rows.filter((row) => before.has(row.email) && before.get(row.email) !== row.value).map((row) => row.email), ...dropped]);
    if (changed.size > 0) {
      const steps = await listSteps(ctx, campaign.id);
      const enrollments = [...(await enrollmentsWithStatus(ctx, campaign.id, "running")), ...(await enrollmentsWithStatus(ctx, campaign.id, "done"))];
      const contacts = await crmContactsByIds(ctx, companyId, [...new Set(enrollments.map((row) => row.contactId))]);
      const emailOf = new Map(contacts.map((contact) => [contact.id, campaignAddress(contact.emails)]));
      const sentTo = new Set(enrollments.filter((row) => sentField(row, steps, field)).map((row) => emailOf.get(row.contactId)).filter(Boolean));
      for (const row of rows) if (changed.has(row.email) && sentTo.has(row.email)) rejected.push({ index: row.index, email: row.email, reason: SENT_FIX });
      for (const email of dropped) if (sentTo.has(email)) rejected.push({ email, reason: SENT_FIX });
    }
  }
  if (rejected.length > 0) {
    return { campaignId: campaign.id, field, set: 0, unchanged: 0, removed: 0, rejected, written: false, rowsHash: rowsHash([...before].map(([email, value]) => ({ email, value }))) };
  }

  const set = await upsertMergeValues(ctx, { companyId, campaignId: campaign.id, field, rows: rows.map(({ email, value }) => ({ email, value })), setBy: actor ? (actor.kind === "auto" ? "auto" : `${actor.kind}:${actor.id}`) : null });
  // Upsert first, then remove: a crash in between leaves the old and the new rows, never none.
  let removed = await deleteMergeValues(ctx, companyId, campaign.id, field, remove);
  if (replace) removed += await deleteMergeValuesNotIn(ctx, companyId, campaign.id, field, rows.map((row) => row.email));
  const after = await mergeValueRows(ctx, companyId, campaign.id, field);
  const approvalReset = set + removed > 0 ? await invalidateApproval(campaign, `the values of {{${field}}} changed`) : false;
  if (set + removed > 0) {
    await logCampaignActivity(ctx, { companyId, actor, action: "set-merge-values", summary: `set ${set} and removed ${removed} value${set + removed === 1 ? "" : "s"} of {{${field}}} on`, campaign, details: { field, set, removed, unchanged: rows.length - set, replace, approvalReset } });
  }
  return { campaignId: campaign.id, field, set, unchanged: rows.length - set, removed, rejected, written: true, count: after.length, rowsHash: rowsHash(after), approvalReset };
}

export async function listMergeValuesTool(ctx: PluginContext, companyId: string, campaign: CampaignDraft, params: Record<string, unknown>, actor: CampaignActor | null) {
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const only = typeof params.field === "string" && params.field.trim() ? params.field.trim().toLowerCase() : undefined;
  const all = await mergeValueRows(ctx, companyId, campaign.id, only);
  const byField = new Map<string, Array<{ email: string; value: string }>>();
  for (const row of all) byField.set(row.field_key, [...(byField.get(row.field_key) ?? []), { email: row.email, value: row.value }]);
  const fields = [...byField].map(([field, rows]) => ({ field, count: rows.length, rowsHash: rowsHash(rows), rows: rows.slice(0, MERGE_MAX_ROWS), capped: rows.length > MERGE_MAX_ROWS }));
  return { campaignId: campaign.id, fields, ...(only ? { field: only, count: fields[0]?.count ?? 0, rowsHash: fields[0]?.rowsHash ?? rowsHash([]) } : {}) };
}
