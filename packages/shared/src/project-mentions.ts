export const PROJECT_MENTION_SCHEME = "project://";
export const AGENT_MENTION_SCHEME = "agent://";
export const USER_MENTION_SCHEME = "user://";
export const SKILL_MENTION_SCHEME = "skill://";
export const ROUTINE_MENTION_SCHEME = "routine://";
export const CANVAS_MENTION_SCHEME = "canvas://";
export const NOTE_MENTION_SCHEME = "note://";
export const DOC_MENTION_SCHEME = "doc://";
export const ARTIFACT_MENTION_SCHEME = "artifact://";
export const ENTITY_MENTION_SCHEME = "entity://";

export type ArtifactMentionSource = "document" | "attachment" | "work_product";
const ARTIFACT_MENTION_SOURCES = new Set<string>(["document", "attachment", "work_product"]);

const HEX_COLOR_RE = /^[0-9a-f]{6}$/i;
const HEX_COLOR_SHORT_RE = /^[0-9a-f]{3}$/i;
const HEX_COLOR_WITH_HASH_RE = /^#[0-9a-f]{6}$/i;
const HEX_COLOR_SHORT_WITH_HASH_RE = /^#[0-9a-f]{3}$/i;
const PROJECT_MENTION_LINK_RE = /\[[^\]]*]\((project:\/\/[^)\s]+)\)/gi;
const AGENT_MENTION_LINK_RE = /\[[^\]]*]\((agent:\/\/[^)\s]+)\)/gi;
const USER_MENTION_LINK_RE = /\[[^\]]*]\((user:\/\/[^)\s]+)\)/gi;
const SKILL_MENTION_LINK_RE = /\[[^\]]*]\((skill:\/\/[^)\s]+)\)/gi;
const ROUTINE_MENTION_LINK_RE = /\[[^\]]*]\((routine:\/\/[^)\s]+)\)/gi;
const CANVAS_MENTION_LINK_RE = /\[[^\]]*]\((canvas:\/\/[^)\s]+)\)/gi;
const NOTE_MENTION_LINK_RE = /\[[^\]]*]\((note:\/\/[^)\s]+)\)/gi;
const DOC_MENTION_LINK_RE = /\[([^\]]*)]\((doc:\/\/[^)\s]+)\)/gi;
const ARTIFACT_MENTION_LINK_RE = /\[([^\]]*)]\((artifact:\/\/[^)\s]+)\)/gi;
const ENTITY_MENTION_LINK_RE = /\[([^\]]*)]\((entity:\/\/[^)\s]+)\)/gi;
const AGENT_ICON_NAME_RE = /^[a-z0-9-]+$/i;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/i;
const SAFE_RELATIVE_APP_HREF_RE = /^\/(?![/\\])[^\s]*$/;

export interface ParsedProjectMention {
  projectId: string;
  color: string | null;
}

export interface ParsedAgentMention {
  agentId: string;
  icon: string | null;
}

export interface ParsedUserMention {
  userId: string;
}

export interface ParsedSkillMention {
  skillId: string;
  slug: string | null;
}

export interface ParsedRoutineMention {
  routineId: string;
}

export interface ParsedCanvasMention {
  canvasId: string;
}

export interface ParsedNoteMention {
  noteId: string;
}

export interface ParsedDocMention {
  documentId: string;
  href: string | null;
}

export interface ExtractedDocMention extends ParsedDocMention {
  label: string;
}

export interface ParsedArtifactMention {
  source: ArtifactMentionSource;
  artifactId: string;
  href: string | null;
}

export interface ExtractedArtifactMention extends ParsedArtifactMention {
  label: string;
}

export interface ParsedEntityMention {
  pluginKey: string;
  entityKind: string;
  entityId: string;
  href: string | null;
}

export interface ExtractedEntityMention extends ParsedEntityMention {
  label: string;
}

function normalizeHexColor(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (HEX_COLOR_WITH_HASH_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (HEX_COLOR_RE.test(trimmed)) {
    return `#${trimmed.toLowerCase()}`;
  }
  if (HEX_COLOR_SHORT_WITH_HASH_RE.test(trimmed)) {
    const raw = trimmed.slice(1).toLowerCase();
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`;
  }
  if (HEX_COLOR_SHORT_RE.test(trimmed)) {
    const raw = trimmed.toLowerCase();
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`;
  }
  return null;
}

export function buildProjectMentionHref(projectId: string, color?: string | null): string {
  const trimmedProjectId = projectId.trim();
  const normalizedColor = normalizeHexColor(color ?? null);
  if (!normalizedColor) {
    return `${PROJECT_MENTION_SCHEME}${trimmedProjectId}`;
  }
  return `${PROJECT_MENTION_SCHEME}${trimmedProjectId}?c=${encodeURIComponent(normalizedColor.slice(1))}`;
}

export function parseProjectMentionHref(href: string): ParsedProjectMention | null {
  if (!href.startsWith(PROJECT_MENTION_SCHEME)) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  if (url.protocol !== "project:") return null;

  const projectId = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  if (!projectId) return null;

  const color = normalizeHexColor(url.searchParams.get("c") ?? url.searchParams.get("color"));

  return {
    projectId,
    color,
  };
}

export function buildAgentMentionHref(agentId: string, icon?: string | null): string {
  const trimmedAgentId = agentId.trim();
  const normalizedIcon = normalizeAgentIcon(icon ?? null);
  if (!normalizedIcon) {
    return `${AGENT_MENTION_SCHEME}${trimmedAgentId}`;
  }
  return `${AGENT_MENTION_SCHEME}${trimmedAgentId}?i=${encodeURIComponent(normalizedIcon)}`;
}

export function parseAgentMentionHref(href: string): ParsedAgentMention | null {
  if (!href.startsWith(AGENT_MENTION_SCHEME)) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  if (url.protocol !== "agent:") return null;

  const agentId = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  if (!agentId) return null;

  return {
    agentId,
    icon: normalizeAgentIcon(url.searchParams.get("i") ?? url.searchParams.get("icon")),
  };
}

export function buildUserMentionHref(userId: string): string {
  return `${USER_MENTION_SCHEME}${userId.trim()}`;
}

export function parseUserMentionHref(href: string): ParsedUserMention | null {
  if (!href.startsWith(USER_MENTION_SCHEME)) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  if (url.protocol !== "user:") return null;

  const userId = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  if (!userId) return null;

  return { userId };
}

export function buildSkillMentionHref(skillId: string, slug?: string | null): string {
  const trimmedSkillId = skillId.trim();
  const normalizedSlug = normalizeSkillSlug(slug ?? null);
  if (!normalizedSlug) {
    return `${SKILL_MENTION_SCHEME}${trimmedSkillId}`;
  }
  return `${SKILL_MENTION_SCHEME}${trimmedSkillId}?s=${encodeURIComponent(normalizedSlug)}`;
}

export function parseSkillMentionHref(href: string): ParsedSkillMention | null {
  if (!href.startsWith(SKILL_MENTION_SCHEME)) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  if (url.protocol !== "skill:") return null;

  const skillId = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  if (!skillId) return null;

  return {
    skillId,
    slug: normalizeSkillSlug(url.searchParams.get("s") ?? url.searchParams.get("slug")),
  };
}

export function buildRoutineMentionHref(routineId: string): string {
  return `${ROUTINE_MENTION_SCHEME}${routineId.trim()}`;
}

export function parseRoutineMentionHref(href: string): ParsedRoutineMention | null {
  if (!href.startsWith(ROUTINE_MENTION_SCHEME)) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  if (url.protocol !== "routine:") return null;

  const routineId = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  if (!routineId) return null;

  return { routineId };
}

export function buildCanvasMentionHref(canvasId: string): string {
  return `${CANVAS_MENTION_SCHEME}${canvasId.trim()}`;
}

export function parseCanvasMentionHref(href: string): ParsedCanvasMention | null {
  if (!href.startsWith(CANVAS_MENTION_SCHEME)) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  if (url.protocol !== "canvas:") return null;

  const canvasId = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  if (!canvasId) return null;

  return { canvasId };
}

export function buildNoteMentionHref(noteId: string): string {
  return `${NOTE_MENTION_SCHEME}${noteId.trim()}`;
}

export function parseNoteMentionHref(href: string): ParsedNoteMention | null {
  if (!href.startsWith(NOTE_MENTION_SCHEME)) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  if (url.protocol !== "note:") return null;

  const noteId = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  if (!noteId) return null;

  return { noteId };
}

function normalizeSafeAppHref(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  return SAFE_RELATIVE_APP_HREF_RE.test(trimmed) ? trimmed : null;
}

export function buildDocMentionHref(input: {
  documentId: string;
  href?: string | null;
}): string {
  const documentId = encodeURIComponent(input.documentId.trim());
  const safeHref = normalizeSafeAppHref(input.href ?? null);
  const base = `${DOC_MENTION_SCHEME}${documentId}`;
  return safeHref ? `${base}?href=${encodeURIComponent(safeHref)}` : base;
}

export function parseDocMentionHref(href: string): ParsedDocMention | null {
  if (!href.startsWith(DOC_MENTION_SCHEME)) return null;

  const rest = href.slice(DOC_MENTION_SCHEME.length);
  const queryIdx = rest.indexOf("?");
  const pathPart = queryIdx === -1 ? rest : rest.slice(0, queryIdx);
  const queryPart = queryIdx === -1 ? "" : rest.slice(queryIdx + 1);
  if (!pathPart || pathPart.includes("/")) return null;

  let documentId: string;
  try {
    documentId = decodeURIComponent(pathPart).trim();
  } catch {
    return null;
  }
  if (!documentId) return null;

  let appHref: string | null = null;
  if (queryPart) {
    const params = new URLSearchParams(queryPart);
    appHref = normalizeSafeAppHref(params.get("href"));
  }

  return { documentId, href: appHref };
}

export function buildArtifactMentionHref(input: {
  source: ArtifactMentionSource;
  artifactId: string;
  href?: string | null;
}): string {
  const source = encodeURIComponent(input.source);
  const artifactId = encodeURIComponent(input.artifactId.trim());
  const safeHref = normalizeSafeAppHref(input.href ?? null);
  const base = `${ARTIFACT_MENTION_SCHEME}${source}/${artifactId}`;
  return safeHref ? `${base}?href=${encodeURIComponent(safeHref)}` : base;
}

export function parseArtifactMentionHref(href: string): ParsedArtifactMention | null {
  if (!href.startsWith(ARTIFACT_MENTION_SCHEME)) return null;

  const rest = href.slice(ARTIFACT_MENTION_SCHEME.length);
  const queryIdx = rest.indexOf("?");
  const pathPart = queryIdx === -1 ? rest : rest.slice(0, queryIdx);
  const queryPart = queryIdx === -1 ? "" : rest.slice(queryIdx + 1);
  const segments = pathPart.split("/");
  if (segments.length !== 2) return null;

  let source: string;
  let artifactId: string;
  try {
    source = decodeURIComponent(segments[0] ?? "").trim();
    artifactId = decodeURIComponent(segments[1] ?? "").trim();
  } catch {
    return null;
  }
  if (!ARTIFACT_MENTION_SOURCES.has(source) || !artifactId) return null;

  let appHref: string | null = null;
  if (queryPart) {
    const params = new URLSearchParams(queryPart);
    appHref = normalizeSafeAppHref(params.get("href"));
  }

  return {
    source: source as ArtifactMentionSource,
    artifactId,
    href: appHref,
  };
}

export function buildEntityMentionHref(input: {
  pluginKey: string;
  entityKind: string;
  entityId: string;
  href?: string | null;
}): string {
  const pluginKey = encodeURIComponent(input.pluginKey.trim());
  const entityKind = encodeURIComponent(input.entityKind.trim());
  const entityId = encodeURIComponent(input.entityId.trim());
  const safeHref = normalizeSafeAppHref(input.href ?? null);
  const base = `${ENTITY_MENTION_SCHEME}${pluginKey}/${entityKind}/${entityId}`;
  return safeHref ? `${base}?href=${encodeURIComponent(safeHref)}` : base;
}

export function parseEntityMentionHref(href: string): ParsedEntityMention | null {
  if (!href.startsWith(ENTITY_MENTION_SCHEME)) return null;

  const rest = href.slice(ENTITY_MENTION_SCHEME.length);
  const queryIdx = rest.indexOf("?");
  const pathPart = queryIdx === -1 ? rest : rest.slice(0, queryIdx);
  const queryPart = queryIdx === -1 ? "" : rest.slice(queryIdx + 1);
  const segments = pathPart.split("/");
  if (segments.length !== 3) return null;

  let pluginKey: string;
  let entityKind: string;
  let entityId: string;
  try {
    pluginKey = decodeURIComponent(segments[0] ?? "").trim();
    entityKind = decodeURIComponent(segments[1] ?? "").trim();
    entityId = decodeURIComponent(segments[2] ?? "").trim();
  } catch {
    return null;
  }
  if (!pluginKey || !entityKind || !entityId) return null;

  let appHref: string | null = null;
  if (queryPart) {
    const params = new URLSearchParams(queryPart);
    appHref = normalizeSafeAppHref(params.get("href"));
  }

  return { pluginKey, entityKind, entityId, href: appHref };
}

export function normalizeEntityMentionPrefix(kind: string): string {
  const trimmed = kind.trim().toLowerCase();
  if (trimmed === "card-post") return "post";
  if (trimmed.startsWith("card-")) return trimmed.slice("card-".length);
  return trimmed;
}

export function extractProjectMentionIds(markdown: string): string[] {
  if (!markdown) return [];
  const ids = new Set<string>();
  const re = new RegExp(PROJECT_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseProjectMentionHref(match[1]);
    if (parsed) ids.add(parsed.projectId);
  }
  return [...ids];
}

export function extractAgentMentionIds(markdown: string): string[] {
  if (!markdown) return [];
  const ids = new Set<string>();
  const re = new RegExp(AGENT_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseAgentMentionHref(match[1]);
    if (parsed) ids.add(parsed.agentId);
  }
  return [...ids];
}

export function extractUserMentionIds(markdown: string): string[] {
  if (!markdown) return [];
  const ids = new Set<string>();
  const re = new RegExp(USER_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseUserMentionHref(match[1]);
    if (parsed) ids.add(parsed.userId);
  }
  return [...ids];
}

export function extractSkillMentionIds(markdown: string): string[] {
  if (!markdown) return [];
  const ids = new Set<string>();
  const re = new RegExp(SKILL_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseSkillMentionHref(match[1]);
    if (parsed) ids.add(parsed.skillId);
  }
  return [...ids];
}

export function extractRoutineMentionIds(markdown: string): string[] {
  if (!markdown) return [];
  const ids = new Set<string>();
  const re = new RegExp(ROUTINE_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseRoutineMentionHref(match[1]);
    if (parsed) ids.add(parsed.routineId);
  }
  return [...ids];
}

export function extractCanvasMentionIds(markdown: string): string[] {
  if (!markdown) return [];
  const ids = new Set<string>();
  const re = new RegExp(CANVAS_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseCanvasMentionHref(match[1]);
    if (parsed) ids.add(parsed.canvasId);
  }
  return [...ids];
}

export function extractNoteMentionIds(markdown: string): string[] {
  if (!markdown) return [];
  const ids = new Set<string>();
  const re = new RegExp(NOTE_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseNoteMentionHref(match[1]);
    if (parsed) ids.add(parsed.noteId);
  }
  return [...ids];
}

export function extractDocMentions(markdown: string): ExtractedDocMention[] {
  if (!markdown) return [];
  const seen = new Set<string>();
  const results: ExtractedDocMention[] = [];
  const re = new RegExp(DOC_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseDocMentionHref(match[2]);
    if (!parsed) continue;
    if (seen.has(parsed.documentId)) continue;
    seen.add(parsed.documentId);
    results.push({ ...parsed, label: (match[1] ?? "").trim() });
  }
  return results;
}

export function extractDocMentionIds(markdown: string): string[] {
  return extractDocMentions(markdown).map((m) => m.documentId);
}

export function extractArtifactMentions(markdown: string): ExtractedArtifactMention[] {
  if (!markdown) return [];
  const seen = new Set<string>();
  const results: ExtractedArtifactMention[] = [];
  const re = new RegExp(ARTIFACT_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseArtifactMentionHref(match[2]);
    if (!parsed) continue;
    const dedupeKey = `${parsed.source}:${parsed.artifactId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push({ ...parsed, label: (match[1] ?? "").trim() });
  }
  return results;
}

export function extractEntityMentions(markdown: string): ExtractedEntityMention[] {
  if (!markdown) return [];
  const seen = new Set<string>();
  const results: ExtractedEntityMention[] = [];
  const re = new RegExp(ENTITY_MENTION_LINK_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const parsed = parseEntityMentionHref(match[2]);
    if (!parsed) continue;
    const dedupeKey = `${parsed.pluginKey}:${parsed.entityKind}:${parsed.entityId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push({ ...parsed, label: (match[1] ?? "").trim() });
  }
  return results;
}

function normalizeAgentIcon(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || !AGENT_ICON_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeSkillSlug(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || !SKILL_SLUG_RE.test(trimmed)) return null;
  return trimmed;
}
