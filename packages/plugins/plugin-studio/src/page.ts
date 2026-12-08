/**
 * What the Studio page needs beyond the agent tools: the model list people may pick from, the asset library with
 * filters, one asset's provenance, and the progress of a person's own requests. None of it returns a link or a
 * storage key: signed links come only from the person-only actions in worker.ts.
 */
import { givenIssues } from "./give.js";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { clientScopeFromInput, scopeOfRow, type ActingRestriction, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { assetOut, getAssetRow, countAssetsByStatus, hasClientAssets, listAssets } from "./assets.js";
import { iso, num, table } from "./db.js";
import { DRIVE_LINK_TYPE, driveCopies } from "./drive.js";
import { driveProvenance } from "./drive-import.js";
import { StudioError } from "./errors.js";
import { DEFAULT_PRESET_RATIO, getPhotoPreset } from "./presets.js";
import { assertReferenceCount, isLipsyncOnly, isSelectable, MODEL_CATALOG, providerOf, referenceIds } from "./models.js";
import type { GenerationRow } from "./generation.js";
import { isTextRow } from "./gemini/price.js";
import { assertListOpen, assertOpenToPerson, personFilter } from "./scope.js";

export interface PageModel {
  id: string;
  label: string;
  kind: "image" | "video";
  ratios: string[];
  resolutions: string[];
  minRefs: number;
  maxRefs: number;
  durations: number[];
  durationField: string | null;
  defaultDuration: number | null;
  backgrounds?: string[];
  tasks?: string[];
}

/**
 * Models people can pick: on the Higgsfield REST API and priced by `estimate` (see models.ts). The estimate is then
 * the real cost of the request as sent. Seedance (billed by tokens) and Veo (not on REST) are listed in
 * UNAVAILABLE_MODELS with the reason instead; agents keep the full tool surface.
 */
export const PAGE_MODELS: readonly PageModel[] = MODEL_CATALOG.filter((m) => isSelectable(m) && !isLipsyncOnly(m)).map(({ id, label, kind, ratios, resolutions, minRefs, maxRefs, durations, durationField, defaultDuration, backgrounds, tasks }) => ({
  id,
  label,
  kind,
  ratios,
  resolutions,
  minRefs,
  maxRefs,
  durations,
  durationField,
  defaultDuration,
  ...(backgrounds?.length ? { backgrounds } : {}),
  ...(tasks?.length ? { tasks } : {}),
}));

/** Shown on the page as not offered or not priced, never hidden. */
export const UNAVAILABLE_MODELS: ReadonlyArray<{ id: string; label: string; kind: "image" | "video"; note: string }> = MODEL_CATALOG.filter((m) => !isSelectable(m)).map(
  (m) => ({ id: m.id, label: m.label, kind: m.kind, note: m.note ?? "Not offered" }),
);

/** Why a Gemini model is not offered yet: its key is not set (PAR-16131). */
export const GEMINI_NOT_SET_NOTE = "Needs the Google Gemini key in Studio's plugin settings";

/**
 * The page's model lists for one company: Gemini models only when the company's Gemini key is set (or fake mode);
 * otherwise they are listed as unavailable with the reason, never hidden.
 */
export function pageModelsFor(geminiReady: boolean): { models: readonly PageModel[]; unavailableModels: ReadonlyArray<{ id: string; label: string; kind: "image" | "video"; note: string }> } {
  if (geminiReady) return { models: PAGE_MODELS, unavailableModels: UNAVAILABLE_MODELS };
  const gemini = PAGE_MODELS.filter((m) => providerOf(m.id) === "gemini");
  return {
    models: PAGE_MODELS.filter((m) => providerOf(m.id) !== "gemini"),
    unavailableModels: [...UNAVAILABLE_MODELS, ...gemini.map((m) => ({ id: m.id, label: m.label, kind: m.kind, note: GEMINI_NOT_SET_NOTE }))],
  };
}

/** Turns the page's form into the engine's request. Anything outside the offered models and values is refused. */
export function pageRequest(input: Record<string, unknown>): Record<string, unknown> {
  const model = PAGE_MODELS.find((m) => m.id === String(input.model ?? ""));
  if (!model) throw new StudioError("Pick one of the models the Studio page offers.", "bad_model");
  const preset = input.preset === undefined || input.preset === null || input.preset === "" ? null : getPhotoPreset(input.preset);
  if (input.preset && !preset) throw new StudioError("Pick one of the styles the Studio page offers.", "unknown_preset");
  const task = typeof input.task === "string" && input.task.trim() ? input.task.trim() : null;
  if (task !== null && !model.tasks?.includes(task)) throw new StudioError(`${model.label} doesn't offer task ${task}.`, "bad_request");
  // A model without ratios or resolutions takes no such field, so none is sent.
  const ratio = model.ratios.length ? String(input.ratio ?? (preset ? DEFAULT_PRESET_RATIO : model.ratios[0])) : null;
  const defaultRes = task && model.resolutions.includes("2K") ? "2K" : model.resolutions[0];
  const resolution = model.resolutions.length ? String(input.resolution ?? defaultRes) : null;
  if (ratio !== null && !model.ratios.includes(ratio)) throw new StudioError(`${model.label} doesn't offer the ratio ${ratio}.`, "bad_request");
  if (resolution !== null && !model.resolutions.includes(resolution)) throw new StudioError(`${model.label} doesn't offer ${resolution}.`, "bad_request");
  // Only a model with a duration field gets one; a request naming a length the model lacks is refused by requestBody.
  const durationKey = model.durationField;
  const duration = input.duration === undefined || input.duration === null || input.duration === "" ? null : Number(input.duration);
  if (duration !== null && !durationKey) throw new StudioError(`${model.label} takes no duration in Studio.`, "no_duration");
  if (duration !== null && !model.durations.includes(duration)) throw new StudioError(`${model.label} doesn't offer ${String(input.duration)} seconds.`, "bad_duration");
  const background = typeof input.background === "string" && input.background.trim() ? input.background.trim() : null;
  if (background !== null && !model.backgrounds?.includes(background)) throw new StudioError(`${model.label} doesn't offer background ${background}.`, "bad_request");
  const thinkingLevel = typeof input.thinking_level === "string" && input.thinking_level.trim() ? input.thinking_level.trim() : null;
  const references = referenceIds(input.referenceAssetIds);
  assertReferenceCount(model.id, references.length);
  const out: Record<string, unknown> = {
    model: model.id,
    prompt: input.prompt,
    ...(preset ? { preset: preset.id } : {}),
    params: {
      ...(ratio === null ? {} : { aspect_ratio: ratio }),
      ...(resolution === null ? {} : { resolution }),
      ...(duration === null || !durationKey ? {} : { [durationKey]: duration }),
      ...(background === null ? {} : { background }),
      ...(task === null ? {} : { task }),
      ...(thinkingLevel === null ? {} : { thinking_level: thinkingLevel }),
    },
    batchSize: input.batchSize === undefined || input.batchSize === "" ? 1 : Number(input.batchSize),
    ...(references.length ? { referenceAssetIds: references } : {}),
  };
  if (typeof input.name === "string" && input.name.trim()) out.name = input.name;
  const client = typeof input.client === "string" ? input.client.trim() : "";
  if (client && client !== "own") out.client = client;
  return out;
}

/** The page's client filter: "" is everything, "own" is own work, else "company:<id>" or "contact:<id>". */
export function clientFilter(value: unknown): ClientScope | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return undefined;
  if (text === "own") return null;
  const scope = clientScopeFromInput({ client: text });
  if (!scope) throw new StudioError("That client filter is not one Studio knows.", "bad_client");
  return scope;
}

export const ASSET_STATUSES = ["draft", "approved", "rejected", "archived"] as const;

/**
 * The library for a person. A restricted member's holds own work only; with core's answer missing it is refused when a
 * client's file is under these filters (PAR-14298).
 */
export async function pageAssets(ctx: PluginContext, companyId: string, params: Record<string, unknown>, restriction: ActingRestriction) {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const kind = str(params.kind);
  if (kind && kind !== "image" && kind !== "video" && kind !== "audio") throw new StudioError("kind is image, video or audio.", "bad_request");
  const filter = {
    scope: personFilter(clientFilter(params.client), restriction),
    projectId: str(params.projectId),
    kind,
    status: str(params.status),
    limit: typeof params.limit === "number" ? params.limit : 60,
    sort: params.sort === "oldest" ? ("oldest" as const) : ("newest" as const),
  };
  // The status counts span every status, so the check does too.
  if (restriction === "unavailable" && filter.scope === undefined) assertListOpen(await hasClientAssets(ctx, companyId, { ...filter, status: null }), restriction);
  const [assets, counts] = await Promise.all([listAssets(ctx, companyId, filter), countAssetsByStatus(ctx, companyId, filter)]);
  return { assets, counts };
}

/** One asset with where it came from: prompt, model, cost, who made it, and what it's linked to. A client's is for people who may see client work. */
export async function assetDetail(ctx: PluginContext, companyId: string, assetId: string, restriction: ActingRestriction) {
  if (!assetId) throw new StudioError("assetId is required.", "bad_request");
  const row = await getAssetRow(ctx, companyId, assetId);
  assertOpenToPerson(scopeOfRow(row), restriction);
  const [made] = await ctx.db.query<{ created_by_agent_id: string | null; created_by_user_id: string | null; source_ref: string | null }>(
    `SELECT created_by_agent_id, created_by_user_id, source_ref FROM ${table(ctx, "assets")} WHERE company_id = $1 AND id = $2`,
    [companyId, assetId],
  );
  const links = await ctx.db.query<{ target_type: string; target_id: string }>(
    `SELECT target_type, target_id FROM ${table(ctx, "asset_links")} WHERE company_id = $1 AND asset_id = $2 ORDER BY created_at`,
    [companyId, assetId],
  );
  const gen = row.generation_id
    ? (await ctx.db.query<GenerationRow>(`SELECT * FROM ${table(ctx, "generations")} WHERE company_id = $1 AND id = $2`, [companyId, row.generation_id]))[0]
    : undefined;
  const issueId = gen?.issue_id ?? links.find((l) => l.target_type === "issue")?.target_id ?? null;
  const issue = issueId ? await ctx.issues.get(issueId, companyId).catch(() => null) : null;
  return {
    asset: assetOut(row),
    madeBy: { agentId: made?.created_by_agent_id ?? gen?.agent_id ?? null, userId: made?.created_by_user_id ?? gen?.user_id ?? null },
    generation: gen
      ? {
          id: gen.id,
          model: gen.model,
          prompt: gen.prompt,
          params: gen.params,
          estimatedCredits: num(gen.estimated_credits),
          actualCredits: gen.actual_credits == null ? null : num(gen.actual_credits),
          runId: (gen as GenerationRow & { run_id?: string | null }).run_id ?? null,
          createdAt: iso(gen.created_at),
          finishedAt: iso(gen.finished_at),
        }
      : null,
    issue: issue ? { id: String(issue.id), identifier: (issue as { identifier?: string | null }).identifier ?? null, title: (issue as { title?: string | null }).title ?? null } : null,
    links: links.filter((l) => l.target_type !== DRIVE_LINK_TYPE).map((l) => ({ targetType: l.target_type, targetId: l.target_id })),
    // People's page only; agents never see Drive links.
    drive: await driveCopies(ctx, companyId, assetId),
    givenTo: await givenIssues(ctx, companyId, assetId, links.filter((l) => l.target_type === "issue").map((l) => l.target_id)),
    provenance: await driveProvenance(ctx, companyId, assetId),
  };
}

/** The progress of the batches a person asked for on the page, by group id. A restricted member sees own work only. */
export async function pageGenerations(ctx: PluginContext, companyId: string, groupIds: unknown, restriction: ActingRestriction) {
  const ids = Array.isArray(groupIds) ? groupIds.filter((g): g is string => typeof g === "string" && g.length > 0).slice(0, 20) : [];
  if (ids.length === 0) return { generations: [] };
  const rows = await ctx.db.query<GenerationRow>(
    `SELECT * FROM ${table(ctx, "generations")} WHERE company_id = $1 AND group_id IN (SELECT jsonb_array_elements_text($2::jsonb))${restriction === "restricted" ? " AND client_ref IS NULL" : ""} ORDER BY created_at DESC`,
    // The host expands a JS array param into a tuple, so arrays go in as JSON.
    [companyId, JSON.stringify(ids)],
  );
  assertListOpen(rows.some((r) => r.client_ref), restriction);
  const doneIds = rows.filter((r) => r.status === "succeeded").map((r) => r.id);
  const byGen = new Map<string, string[]>();
  if (doneIds.length > 0) {
    const assetRows = await ctx.db.query<{ id: string; generation_id: string | null }>(
      `SELECT id, generation_id FROM ${table(ctx, "assets")} WHERE company_id = $1 AND generation_id IN (SELECT jsonb_array_elements_text($2::jsonb)) ORDER BY created_at ASC, id ASC`,
      [companyId, JSON.stringify(doneIds)],
    );
    for (const a of assetRows) {
      if (!a.generation_id) continue;
      const list = byGen.get(a.generation_id) ?? [];
      list.push(a.id);
      byGen.set(a.generation_id, list);
    }
  }
  return {
    generations: rows.map((r) => {
      const idsForRow = byGen.get(r.id);
      return {
        id: r.id,
        groupId: r.group_id,
        status: r.status,
        model: r.model,
        name: r.name,
        assetId: r.asset_id,
        ...(idsForRow && idsForRow.length > 1 ? { assetIds: idsForRow } : {}),
        // A Gemini write is text, never a file: the page must not wait for or draw a file for it.
        output: isTextRow(r) ? ("text" as const) : ("file" as const),
        estimatedCredits: num(r.estimated_credits),
        error: r.error_message,
        createdAt: iso(r.created_at),
      };
    }),
  };
}
