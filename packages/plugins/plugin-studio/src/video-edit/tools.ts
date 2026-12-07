/**
 * The video edit agent tools (PAR-8276 A8b): the same functions as the page actions (actions.ts), called with the
 * agent's run. Reads are open to the company; every tool is company-scoped by the run. The project comes from the
 * issue of the run unless the call names one.
 */
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import type { BrandKitReader } from "../brand-kit.js";
import { StudioError } from "../errors.js";
import { assertReachable, scopeForWork, scopeInput } from "../scope.js";
import { applyOpsAction, cancelMatteAction, cancelRenderAction, changeBackgroundAction, createEditAction, deleteEditAction, getEditAction, listEditsAction, listVersionsAction, removeBackgroundAction, renderAction, renderStatusAction, restoreVersionAction, saveVersionAction, useCutOutAction, type ActionDeps } from "./actions.js";
import { applyBrandKitAction } from "./apply-brand-kit.js";
import { brandKitAction } from "./brand-kits.js";
import { saveEditTemplateAction } from "./edit-templates.js";
import { createFromTemplateAction, listEditTemplatesAction } from "./from-template.js";
import { captionClipAction, type CaptionDeps } from "./auto-caption.js";
import { detectBeatsAction, type BeatDeps } from "./beats.js";
import { cutToBeatAction } from "./cut-to-beat.js";
import { motionCardAction, type MotionRenderDeps } from "./motion-render.js";
import { musicAction, type MusicDeps } from "./music.js";
import { reframeClipAction, type ReframeDeps } from "./reframe.js";
import { addSfxAction, type SfxDeps } from "./sfx.js";
import { cutSilencesAction, type SilenceDeps } from "./silence.js";
import { cutRangesAction, transcriptClipAction } from "./smart-cut.js";
import { voiceoverAction, type VoiceoverDeps } from "./voiceover.js";

export const VIDEO_EDIT_TOOL_NAMES = [
  "video-edit-create",
  "video-edit-get",
  "video-edit-list",
  "video-edit-apply-ops",
  "video-edit-caption",
  "video-edit-reframe",
  "video-edit-remove-background",
  "video-edit-use-cut-out",
  "video-edit-change-background",
  "video-edit-cancel-matte",
  "video-edit-render",
  "video-edit-render-status",
  "video-edit-cancel-render",
  "video-edit-versions-list",
  "video-edit-version-save",
  "video-edit-restore",
  "video-edit-delete",
  "video-edit-voiceover",
  "video-edit-music",
  "video-edit-add-sfx",
  "video-edit-detect-beats",
  "video-edit-cut-to-beat",
  "video-edit-cut-silences",
  "video-edit-transcript",
  "video-edit-cut-ranges",
  "video-edit-motion-card",
  "video-edit-brand-kit",
  "video-edit-apply-brand-kit",
  "video-edit-template-save",
  "video-edit-template-list",
  "video-edit-from-template",
] as const;

export const isVideoEditTool = (name: string): boolean => (VIDEO_EDIT_TOOL_NAMES as readonly string[]).includes(name);

/** Runs one video edit tool. `work.projectId` is the project of the run's issue (worker.ts workOf). */
export async function runVideoEditTool(
  ctx: PluginContext,
  name: string,
  params: Record<string, unknown>,
  run: Pick<ToolRunContext, "companyId" | "agentId"> & { runId?: string },
  work: { projectId: string | null; issueId?: string | null },
  deps: ActionDeps & CaptionDeps & { voiceover?: VoiceoverDeps; music?: MusicDeps; sfx?: SfxDeps; motion?: MotionRenderDeps; beats?: BeatDeps; silence?: SilenceDeps; brandKit?: BrandKitReader; reframe?: ReframeDeps } = {},
): Promise<unknown> {
  const companyId = run.companyId;
  const actor = { agentId: run.agentId };
  switch (name) {
    case "video-edit-create": {
      const projectId = (typeof params.projectId === "string" && params.projectId.trim()) || work.projectId;
      return createEditAction(ctx, companyId, { ...params, projectId }, actor, deps);
    }
    case "video-edit-get":
      return getEditAction(ctx, companyId, params);
    case "video-edit-list":
      return listEditsAction(ctx, companyId, params);
    case "video-edit-apply-ops":
      return applyOpsAction(ctx, companyId, params, actor);
    case "video-edit-caption":
      return captionClipAction(ctx, companyId, params, actor, deps);
    case "video-edit-reframe":
      return reframeClipAction(ctx, companyId, params, actor, deps.reframe);
    case "video-edit-remove-background":
      // The run's project sets whose clips it may cut out; the run id applies the one-job-per-run brake.
      return removeBackgroundAction(ctx, companyId, params, { agentId: run.agentId, runId: run.runId ?? null, issueId: work.issueId ?? null }, (scope) => assertReachable(ctx, companyId, scope, work.projectId));
    case "video-edit-use-cut-out":
      return useCutOutAction(ctx, companyId, params, actor, (scope) => assertReachable(ctx, companyId, scope, work.projectId));
    case "video-edit-change-background":
      return changeBackgroundAction(ctx, companyId, params, { agentId: run.agentId, runId: run.runId ?? null, issueId: work.issueId ?? null }, (scope) => assertReachable(ctx, companyId, scope, work.projectId));
    case "video-edit-cancel-matte":
      return cancelMatteAction(ctx, companyId, params, (scope) => assertReachable(ctx, companyId, scope, work.projectId));
    case "video-edit-render":
      return renderAction(ctx, companyId, params, actor);
    case "video-edit-render-status":
      return renderStatusAction(ctx, companyId, params);
    case "video-edit-cancel-render":
      return cancelRenderAction(ctx, companyId, params, actor);
    case "video-edit-versions-list":
      return listVersionsAction(ctx, companyId, params);
    case "video-edit-version-save":
      return saveVersionAction(ctx, companyId, params, actor);
    case "video-edit-restore":
      return restoreVersionAction(ctx, companyId, params, actor);
    case "video-edit-delete":
      return deleteEditAction(ctx, companyId, params, actor);
    case "video-edit-voiceover":
      // The run id lets the per-run spend limit apply, like studio-generate.
      return voiceoverAction(ctx, companyId, params, { agentId: run.agentId, runId: run.runId ?? null, issueId: work.issueId ?? null }, deps.voiceover);
    case "video-edit-music":
      return musicAction(ctx, companyId, params, { agentId: run.agentId, runId: run.runId ?? null, issueId: work.issueId ?? null }, deps.music);
    case "video-edit-add-sfx":
      return addSfxAction(ctx, companyId, params, actor, deps.sfx);
    case "video-edit-detect-beats":
      return detectBeatsAction(ctx, companyId, params, deps.beats);
    case "video-edit-cut-to-beat":
      return cutToBeatAction(ctx, companyId, params, actor, deps.beats);
    case "video-edit-cut-silences":
      return cutSilencesAction(ctx, companyId, params, actor, deps.silence);
    case "video-edit-transcript":
      return transcriptClipAction(ctx, companyId, params, deps);
    case "video-edit-cut-ranges":
      return cutRangesAction(ctx, companyId, params, actor);
    case "video-edit-motion-card": {
      const where = await scopeForWork(ctx, companyId, scopeInput(params), work.projectId);
      const projectId = (typeof params.projectId === "string" && params.projectId.trim()) || work.projectId;
      return motionCardAction(ctx, companyId, where, params, actor, { projectId, issueId: work.issueId ?? null }, deps.motion);
    }
    case "video-edit-brand-kit": {
      // The scope is the issue's project's client unless the call names one; naming another client is refused.
      const where = await scopeForWork(ctx, companyId, scopeInput(params), work.projectId);
      return brandKitAction(ctx, companyId, params, where, actor, deps.brandKit);
    }
    case "video-edit-apply-brand-kit":
      // The kit is the edit's own scope's: the edit names it, not the run's project (another client's kit is refused).
      return applyBrandKitAction(ctx, companyId, params, actor, { probe: deps.probe, brandKit: deps.brandKit });
    case "video-edit-template-save":
      // Filed under the edit's own scope or own work; the edit names the scope, not the run's project.
      return saveEditTemplateAction(ctx, companyId, params, actor);
    case "video-edit-template-list": {
      // The templates a new edit in this scope may use: the issue's project's client unless the call names one.
      const where = await scopeForWork(ctx, companyId, scopeInput(params), work.projectId);
      return listEditTemplatesAction(ctx, companyId, where.scope);
    }
    case "video-edit-from-template": {
      const projectId = (typeof params.projectId === "string" && params.projectId.trim()) || work.projectId;
      return createFromTemplateAction(ctx, companyId, { ...params, projectId }, actor);
    }
    default:
      throw new StudioError(`Unknown tool ${name}`);
  }
}
