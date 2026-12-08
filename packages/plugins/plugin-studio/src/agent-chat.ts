/**
 * Reusable live Agent Chat backend for Studio surfaces (`video_edit` and `canvas`).
 * Links a Paperclip issue per Studio target using plugin state (zero DB migrations, zero new capabilities),
 * posts follow-up comments via `ctx.issues.createComment`, wakes the assigned agent via `ctx.issues.requestWakeup`,
 * and returns live messages + target revision so the UI auto-refreshes when the agent edits the timeline or board.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { StudioError } from "./errors.js";
import { getCanvas } from "./canvas.js";
import { getVideoEdit } from "./video-edit/store.js";

export type StudioChatTargetKind = "video_edit" | "canvas";

interface StoredChatLink {
  issueId: string;
  assigneeAgentId: string | null;
  userMessageIds: string[];
  initialMessage?: string;
  createdAt: string;
}

export interface StudioChatMessage {
  id: string;
  role: "user" | "agent" | "system";
  authorName: string;
  body: string;
  createdAt: string;
}

export interface StudioChatView {
  targetKind: StudioChatTargetKind;
  targetId: string;
  targetRevision: string | number | null;
  thread: {
    issueId: string;
    identifier: string | null;
    title: string;
    status: string;
    assigneeAgentId: string | null;
    assigneeName: string | null;
    messages: StudioChatMessage[];
  } | null;
}

const STATE_NAMESPACE = "studio-chat";
const MAX_MESSAGE_CHARS = 4000;

function parseTarget(params: Record<string, unknown>): { targetKind: StudioChatTargetKind; targetId: string } {
  const kind = params.targetKind;
  if (kind !== "video_edit" && kind !== "canvas") {
    throw new StudioError('targetKind must be "video_edit" or "canvas".', "bad_request");
  }
  const id = typeof params.targetId === "string" ? params.targetId.trim() : "";
  if (!id || id.length > 120) throw new StudioError("targetId is required.", "bad_request");
  return { targetKind: kind, targetId: id };
}

function stateKeyFor(companyId: string, targetKind: StudioChatTargetKind, targetId: string) {
  return { scopeKind: "company" as const, scopeId: companyId, namespace: STATE_NAMESPACE, stateKey: `${targetKind}:${targetId}` };
}

async function readLink(ctx: PluginContext, companyId: string, targetKind: StudioChatTargetKind, targetId: string): Promise<StoredChatLink | null> {
  const raw = await ctx.state.get(stateKeyFor(companyId, targetKind, targetId)).catch(() => null);
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<StoredChatLink>;
  if (typeof r.issueId !== "string" || !r.issueId) return null;
  return {
    issueId: r.issueId,
    assigneeAgentId: typeof r.assigneeAgentId === "string" ? r.assigneeAgentId : null,
    userMessageIds: Array.isArray(r.userMessageIds) ? r.userMessageIds.filter((x): x is string => typeof x === "string") : [],
    initialMessage: typeof r.initialMessage === "string" ? r.initialMessage : undefined,
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
  };
}

async function targetMeta(ctx: PluginContext, companyId: string, targetKind: StudioChatTargetKind, targetId: string) {
  if (targetKind === "video_edit") {
    const edit = await getVideoEdit(ctx, companyId, targetId);
    const clips = edit.doc.tracks.reduce((n, t) => n + t.clips.length, 0);
    return {
      title: edit.title || "Untitled video",
      revision: edit.revision as string | number,
      summary: `${edit.doc.project.size} (${edit.doc.project.width}x${edit.doc.project.height} @ ${edit.doc.project.fps}fps) · ${edit.doc.tracks.length} tracks · ${clips} clips`,
      link: `/studio-editor?edit=${encodeURIComponent(edit.id)}`,
      projectId: null as string | null,
    };
  }
  const canvas = await getCanvas(ctx, companyId, targetId);
  const cards = Array.isArray(canvas.doc?.nodes) ? canvas.doc.nodes.length : 0;
  return {
    title: canvas.title || "Untitled canvas",
    revision: canvas.updatedAt ?? null,
    summary: `${cards} card${cards === 1 ? "" : "s"} on board`,
    link: `/studio-canvas?canvas=${encodeURIComponent(canvas.id)}`,
    projectId: canvas.projectId ?? null,
  };
}

function buildInitialIssueDescription(
  targetKind: StudioChatTargetKind,
  targetId: string,
  meta: { title: string; summary: string; link: string },
  message: string,
): string {
  if (targetKind === "video_edit") {
    return [
      `Live Studio Video Editor chat for **${meta.title}**.`,
      "",
      `- **Edit ID:** \`${targetId}\``,
      `- **Editor link:** \`${meta.link}\``,
      `- **Timeline:** ${meta.summary}`,
      "",
      "### Director Request",
      message,
      "",
      "### Workflow Instructions",
      "- Use the `video-editor` skill and `video-edit-*` tools directly on this Edit ID.",
      "- Prefer Google Gemini (`gemini-nano-banana-3` for stills/transparent PNGs/4K-8K/editable SVG/layer splits, `gemini-omni-1.2-flash` for video with sound, Gemini 3.8 TTS, Gemini Lyria) and free stock (`studio-search-stock` / `studio-import-stock`) alongside Higgsfield where appropriate.",
      "- Save a version snapshot (`video-edit-version-save`) before major changes, reply concisely in this thread with what you changed, and run `studio-qa-asset` when rendering.",
    ].join("\n");
  }
  return [
    `Live Studio Canvas chat for **${meta.title}**.`,
    "",
    `- **Canvas ID:** \`${targetId}\``,
    `- **Canvas link:** \`${meta.link}\``,
    `- **Board:** ${meta.summary}`,
    "",
    "### Director Request",
    message,
    "",
    "### Workflow Instructions",
    "- Use Studio tools (`studio-search-stock`, `studio-import-stock`, `studio-generate` with `gemini-nano-banana-3` for transparent PNGs/4K/8K/upscale/editable SVG/layer decomposition or Higgsfield, `studio-write`, `canvas-write-text`, `canvas-create-from-brief`) as needed and reply concisely in this thread.",
  ].join("\n");
}

async function resolveAgentNames(ctx: PluginContext, companyId: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const list = await ctx.agents.list({ companyId, limit: 500 }).catch(() => []);
  for (const a of list as Array<{ id?: string; name?: string | null }>) {
    if (a.id) map.set(a.id, a.name?.trim() || a.id);
  }
  return map;
}

/** Read the live linked Paperclip agent chat thread for a video edit or canvas board. */
export async function getStudioAgentChat(ctx: PluginContext, companyId: string, params: Record<string, unknown>): Promise<StudioChatView> {
  const { targetKind, targetId } = parseTarget(params);
  const meta = await targetMeta(ctx, companyId, targetKind, targetId);
  const link = await readLink(ctx, companyId, targetKind, targetId);
  if (!link) return { targetKind, targetId, targetRevision: meta.revision, thread: null };

  const issue = await ctx.issues.get(link.issueId, companyId).catch(() => null);
  if (!issue) return { targetKind, targetId, targetRevision: meta.revision, thread: null };

  const [comments, agentNames] = await Promise.all([
    ctx.issues.listComments(issue.id, companyId).catch(() => []),
    resolveAgentNames(ctx, companyId),
  ]);
  const userIds = new Set(link.userMessageIds);
  const messages: StudioChatMessage[] = [];
  if (link.initialMessage) {
    messages.push({
      id: `init:${issue.id}`,
      role: "user",
      authorName: "You",
      body: link.initialMessage,
      createdAt: link.createdAt,
    });
  }
  for (const c of comments) {
    const isUser = userIds.has(c.id) || (Boolean(c.authorUserId) && !c.authorAgentId);
    const isAgent = !isUser && Boolean(c.authorAgentId);
    const authorName = isUser
      ? (c.authorName?.trim() || "You")
      : isAgent
        ? (c.authorName?.trim() || agentNames.get(c.authorAgentId!) || "Agent")
        : (c.authorName?.trim() || "Studio");
    messages.push({
      id: c.id,
      role: isUser ? "user" : isAgent ? "agent" : "system",
      authorName,
      body: c.body,
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt ?? ""),
    });
  }

  const assigneeId = issue.assigneeAgentId ?? link.assigneeAgentId ?? null;
  return {
    targetKind,
    targetId,
    targetRevision: meta.revision,
    thread: {
      issueId: issue.id,
      identifier: issue.identifier ?? null,
      title: issue.title,
      status: issue.status,
      assigneeAgentId: assigneeId,
      assigneeName: assigneeId ? (agentNames.get(assigneeId) ?? assigneeId) : null,
      messages,
    },
  };
}

/** Send a chat message to the Studio agent thread (creating & waking a linked Paperclip issue if needed). */
/**
 * `actor`: the person who sent the message (PAR-17088). Each wake it causes names that person; an agent or a job sends none.
 */
export async function sendStudioAgentChat(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: { actorUserId?: string | null } = {}): Promise<StudioChatView> {
  const { targetKind, targetId } = parseTarget(params);
  const message = typeof params.message === "string" ? params.message.trim() : "";
  if (!message) throw new StudioError("Write a message for the agent first.", "bad_request");
  if (message.length > MAX_MESSAGE_CHARS) throw new StudioError(`Message is too long (max ${MAX_MESSAGE_CHARS} characters).`, "bad_request");

  const requestedAgentId = typeof params.assigneeAgentId === "string" && params.assigneeAgentId.trim() ? params.assigneeAgentId.trim() : null;
  const startNew = params.startNewThread === true;
  const meta = await targetMeta(ctx, companyId, targetKind, targetId);
  const existing = startNew ? null : await readLink(ctx, companyId, targetKind, targetId);
  const existingIssue = existing ? await ctx.issues.get(existing.issueId, companyId).catch(() => null) : null;
  const reuse = existing && existingIssue && existingIssue.status !== "done" && existingIssue.status !== "cancelled";

  if (!reuse) {
    if (!requestedAgentId) throw new StudioError("Pick an agent to chat with first.", "bad_request");
    const issue = await ctx.issues.create({
      companyId,
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      title: `${targetKind === "video_edit" ? "Video Edit" : "Canvas"}: ${meta.title}`.slice(0, 180),
      description: buildInitialIssueDescription(targetKind, targetId, meta, message),
      status: "todo",
      assigneeAgentId: requestedAgentId,
    });
    const link: StoredChatLink = {
      issueId: issue.id,
      assigneeAgentId: requestedAgentId,
      userMessageIds: [],
      initialMessage: message,
      createdAt: new Date().toISOString(),
    };
    await ctx.state.set(stateKeyFor(companyId, targetKind, targetId), link);
    await ctx.issues.requestWakeup(issue.id, companyId, {
      reason: "studio_agent_chat_started",
      idempotencyKey: `studio-chat-start:${issue.id}`,
      ...(actor.actorUserId ? { actorUserId: actor.actorUserId } : {}),
    }).catch(() => undefined);
    return getStudioAgentChat(ctx, companyId, { targetKind, targetId });
  }

  const comment = await ctx.issues.createComment(existingIssue.id, message, companyId);
  const updatedLink: StoredChatLink = {
    ...existing,
    userMessageIds: [...existing.userMessageIds.slice(-199), comment.id],
  };
  await ctx.state.set(stateKeyFor(companyId, targetKind, targetId), updatedLink);
  await ctx.issues.requestWakeup(existingIssue.id, companyId, {
    reason: "studio_agent_chat_reply",
    idempotencyKey: `studio-chat-msg:${comment.id}`,
    ...(actor.actorUserId ? { actorUserId: actor.actorUserId } : {}),
  }).catch(() => undefined);
  return getStudioAgentChat(ctx, companyId, { targetKind, targetId });
}

/** Unlinks the current chat thread so the user can start a fresh thread (old Paperclip issue stays intact). */
export async function resetStudioAgentChat(ctx: PluginContext, companyId: string, params: Record<string, unknown>): Promise<{ ok: true }> {
  const { targetKind, targetId } = parseTarget(params);
  await ctx.state.delete(stateKeyFor(companyId, targetKind, targetId)).catch(() => undefined);
  return { ok: true };
}
