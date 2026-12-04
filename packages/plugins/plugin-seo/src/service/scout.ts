/**
 * Growth Scout (0.56.0): weekday trend & free-tool ideas + weekly competitor watch.
 *
 * Strictly gated by the per-sprint `growthScout` switch (off until a person turns it on).
 * Ideas are surfaced to the owner via Cockpit Decide (`partnersinbiz.cockpit:ask-owner`)
 * so nothing is built without a tap.
 */
import { randomUUID } from "node:crypto";
import * as db from "../db.js";
import { offMessage } from "../engine/switches.js";
import { companyInfo, num, oneOf, reqStr, SeoError, str, type Actor, type Env, type Params } from "./common.js";
import { assertWritable, requireSprint } from "./context.js";
import { requireOn } from "./switches.js";

function ideaView(row: db.ScoutIdea) {
  return {
    ideaId: row.id,
    sprintId: row.sprintId,
    batchDate: row.batchDate,
    kind: row.kind,
    title: row.title,
    targetKeyword: row.targetKeyword,
    rationale: row.rationale,
    sourceUrls: row.sourceUrls,
    status: row.status,
    decideAskId: row.decideAskId,
    buildIssueId: row.buildIssueId,
    liveUrl: row.liveUrl,
    updatedAt: row.updatedAt,
  };
}

function stringUrls(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string" && /^https?:\/\//i.test(v.trim()))
    .map((v) => v.trim())
    .slice(0, 10);
}

export async function recordScoutIdeasTool(env: Env, companyId: string, _actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  requireOn(sprint, "growthScout", offMessage("growthScout"));
  if (!Array.isArray(params.ideas) || params.ideas.length === 0) throw new SeoError("ideas must be a non-empty array");
  if (params.ideas.length > 5) throw new SeoError("Record at most 5 scout ideas per batch (pick the best 3 for Decide)");

  const info = await companyInfo(env, companyId);
  const batchDate = str(params, "batchDate") ?? info.today;
  const decideAskId = str(params, "decideAskId");
  const created: db.ScoutIdea[] = [];

  for (const item of params.ideas) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new SeoError("Each idea must be an object");
    const rec = item as Record<string, unknown>;
    const title = str(rec, "title");
    const rationale = str(rec, "rationale");
    if (!title) throw new SeoError("Each idea needs a title");
    if (!rationale) throw new SeoError("Each idea needs a rationale backed by trend, volume or competitor evidence");
    const kind = oneOf(rec, "kind", db.SCOUT_IDEA_KINDS) ?? "trend_page";
    const id = randomUUID();
    await db.insertScoutIdea(env.ctx.db, {
      id,
      companyId,
      sprintId: sprint.id,
      clientKind: sprint.clientKind,
      clientRef: sprint.clientRef,
      batchDate,
      kind,
      title: title.slice(0, 140),
      targetKeyword: str(rec, "targetKeyword") ?? null,
      rationale: rationale.slice(0, 600),
      sourceUrls: stringUrls(rec.sourceUrls),
      decideAskId: decideAskId ?? null,
    });
    const saved = await db.getScoutIdea(env.ctx.db, companyId, id);
    if (saved) created.push(saved);
  }

  return {
    sprintId: sprint.id,
    batchDate,
    recorded: created.length,
    ideas: created.map(ideaView),
    decideOptions: [...created.map((idea, idx) => `Build #${idx + 1}: ${idea.title.slice(0, 70)}`), "Skip today"],
  };
}

export async function listScoutIdeasTool(env: Env, companyId: string, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  requireOn(sprint, "growthScout", offMessage("growthScout"));
  const status = oneOf(params, "status", db.SCOUT_IDEA_STATUSES) ?? undefined;
  const kind = oneOf(params, "kind", db.SCOUT_IDEA_KINDS) ?? undefined;
  const limit = num(params, "limit") ?? 50;
  const rows = await db.listScoutIdeas(env.ctx.db, companyId, sprint.id, { status, kind, limit });
  return { sprintId: sprint.id, count: rows.length, ideas: rows.map(ideaView) };
}

export async function updateScoutIdeaTool(env: Env, companyId: string, _actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  requireOn(sprint, "growthScout", offMessage("growthScout"));
  const ideaId = reqStr(params, "ideaId");
  const existing = await db.getScoutIdea(env.ctx.db, companyId, ideaId);
  if (!existing || existing.sprintId !== sprint.id) throw new SeoError("Scout idea not found in this sprint");

  const patch: Record<string, unknown> = {};
  const status = oneOf(params, "status", db.SCOUT_IDEA_STATUSES);
  if (status) patch.status = status;
  if ("decideAskId" in params) patch.decide_ask_id = str(params, "decideAskId");
  if ("buildIssueId" in params) patch.build_issue_id = str(params, "buildIssueId");
  if ("liveUrl" in params) {
    const liveUrl = str(params, "liveUrl");
    if (liveUrl && !/^https?:\/\//i.test(liveUrl)) throw new SeoError("liveUrl must be an http(s) URL");
    patch.live_url = liveUrl;
  }
  if (Object.keys(patch).length > 0) await db.updateScoutIdea(env.ctx.db, companyId, ideaId, patch);
  const updated = await db.getScoutIdea(env.ctx.db, companyId, ideaId);
  return { idea: updated ? ideaView(updated) : null };
}

export async function setCompetitorsTool(env: Env, companyId: string, _actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  if (!Array.isArray(params.competitors)) throw new SeoError("competitors must be an array of { name, url, blogUrl?, changelogUrl?, rssUrl? }");
  if (params.competitors.length > 20) throw new SeoError("Track at most 20 competitors per sprint");

  const clean: db.Sprint["competitorUrls"] = [];
  for (const item of params.competitors) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new SeoError("Each competitor must be an object");
    const rec = item as Record<string, unknown>;
    const name = str(rec, "name");
    const url = str(rec, "url");
    if (!name || !url || !/^https?:\/\//i.test(url)) throw new SeoError("Each competitor needs a name and http(s) url");
    const optUrl = (field: string): string | null => {
      const v = str(rec, field);
      if (!v) return null;
      if (!/^https?:\/\//i.test(v)) throw new SeoError(`${field} must be an http(s) URL`);
      return v;
    };
    clean.push({ name: name.slice(0, 120), url, blogUrl: optUrl("blogUrl"), changelogUrl: optUrl("changelogUrl"), rssUrl: optUrl("rssUrl") });
  }
  await db.updateSprint(env.ctx.db, companyId, sprint.id, { competitor_urls: clean });
  return { sprintId: sprint.id, competitors: clean };
}
