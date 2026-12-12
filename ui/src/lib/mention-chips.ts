import type { CSSProperties } from "react";
import {
  normalizeEntityMentionPrefix,
  parseAgentMentionHref,
  parseArtifactMentionHref,
  parseCanvasMentionHref,
  parseDocMentionHref,
  parseEntityMentionHref,
  parseIssueReferenceHref,
  parseNoteMentionHref,
  parseProjectMentionHref,
  parseRoutineMentionHref,
  parseSkillMentionHref,
  parseUserMentionHref,
  resolveAgentAppearance,
  type AgentAppearance,
  type ArtifactMentionSource,
} from "@paperclipai/shared";
import { agentAvatarUrl } from "@/lib/agent-avatar-url";
import { hexToRgb, pickTextColorForPillBg } from "./color-contrast";

export type ParsedMentionChip =
  | {
      kind: "agent";
      agentId: string;
      icon: string | null;
      appearance?: AgentAppearance | null;
    }
  | {
      kind: "issue";
      identifier: string;
    }
  | {
      kind: "project";
      projectId: string;
      color: string | null;
    }
  | {
      kind: "user";
      userId: string;
    }
  | {
      kind: "skill";
      skillId: string;
      slug: string | null;
    }
  | {
      kind: "routine";
      routineId: string;
    }
  | {
      kind: "canvas";
      canvasId: string;
    }
  | {
      kind: "note";
      noteId: string;
    }
  | {
      kind: "doc";
      documentId: string;
      href: string | null;
    }
  | {
      kind: "artifact";
      source: ArtifactMentionSource;
      artifactId: string;
      href: string | null;
    }
  | {
      kind: "entity";
      pluginKey: string;
      entityKind: string;
      entityId: string;
      href: string | null;
    };

export function parseMentionChipHref(href: string): ParsedMentionChip | null {
  if (/^https?:\/\//i.test(href.trim())) {
    return null;
  }

  const issue = parseIssueReferenceHref(href);
  if (issue) {
    return {
      kind: "issue",
      identifier: issue.identifier,
    };
  }

  const agent = parseAgentMentionHref(href);
  if (agent) {
    return {
      kind: "agent",
      agentId: agent.agentId,
      icon: agent.icon,
    };
  }

  const project = parseProjectMentionHref(href);
  if (project) {
    return {
      kind: "project",
      projectId: project.projectId,
      color: project.color,
    };
  }

  const user = parseUserMentionHref(href);
  if (user) {
    return {
      kind: "user",
      userId: user.userId,
    };
  }

  const skill = parseSkillMentionHref(href);
  if (skill) {
    return {
      kind: "skill",
      skillId: skill.skillId,
      slug: skill.slug,
    };
  }

  const routine = parseRoutineMentionHref(href);
  if (routine) {
    return {
      kind: "routine",
      routineId: routine.routineId,
    };
  }

  const canvas = parseCanvasMentionHref(href);
  if (canvas) {
    return {
      kind: "canvas",
      canvasId: canvas.canvasId,
    };
  }

  const note = parseNoteMentionHref(href);
  if (note) {
    return {
      kind: "note",
      noteId: note.noteId,
    };
  }

  const doc = parseDocMentionHref(href);
  if (doc) {
    return {
      kind: "doc",
      documentId: doc.documentId,
      href: doc.href,
    };
  }

  const artifact = parseArtifactMentionHref(href);
  if (artifact) {
    return {
      kind: "artifact",
      source: artifact.source,
      artifactId: artifact.artifactId,
      href: artifact.href,
    };
  }

  const entity = parseEntityMentionHref(href);
  if (entity) {
    return {
      kind: "entity",
      pluginKey: entity.pluginKey,
      entityKind: entity.entityKind,
      entityId: entity.entityId,
      href: entity.href,
    };
  }

  return null;
}

export function mentionChipInlineStyle(mention: ParsedMentionChip): CSSProperties | undefined {
  const style: CSSProperties & Record<string, string> = {};

  if (mention.kind === "project" && mention.color) {
    const projectStyle = projectMentionColors(mention.color);
    Object.assign(style, projectStyle);
    style["--paperclip-mention-project-color"] = mention.color;
  }

  if (mention.kind === "agent") {
    const appearance = resolveAgentAppearance(mention.appearance, mention.agentId);
    style["--paperclip-mention-avatar-image"] = `url("${agentAvatarUrl(appearance, 16, 2)}")`;
  }

  return Object.keys(style).length > 0 ? (style as CSSProperties) : undefined;
}

export function applyMentionChipDecoration(element: HTMLElement, mention: ParsedMentionChip) {
  clearMentionChipDecoration(element);
  element.dataset.mentionKind = mention.kind;
  if (mention.kind === "entity") {
    element.dataset.mentionEntityPrefix = normalizeEntityMentionPrefix(mention.entityKind);
  }
  element.setAttribute("contenteditable", "false");
  element.classList.add("paperclip-mention-chip", `paperclip-mention-chip--${mention.kind}`);
  if (mention.kind === "project") {
    element.classList.add("paperclip-project-mention-chip");
  }

  const style = mentionChipInlineStyle(mention);
  if (!style) return;
  for (const [key, value] of Object.entries(style)) {
    if (typeof value === "string") {
      if (key.startsWith("--")) {
        element.style.setProperty(key, value);
      } else {
        (element.style as CSSStyleDeclaration & Record<string, string>)[key] = value;
      }
    }
  }
}

export function clearMentionChipDecoration(element: HTMLElement) {
  delete element.dataset.mentionKind;
  delete element.dataset.mentionEntityPrefix;
  element.classList.remove(
    "paperclip-mention-chip",
    "paperclip-mention-chip--agent",
    "paperclip-mention-chip--issue",
    "paperclip-mention-chip--project",
    "paperclip-mention-chip--routine",
    "paperclip-mention-chip--user",
    "paperclip-mention-chip--skill",
    "paperclip-mention-chip--canvas",
    "paperclip-mention-chip--note",
    "paperclip-mention-chip--doc",
    "paperclip-mention-chip--artifact",
    "paperclip-mention-chip--entity",
    "paperclip-project-mention-chip",
  );
  element.removeAttribute("contenteditable");
  element.style.removeProperty("border-color");
  element.style.removeProperty("background-color");
  element.style.removeProperty("color");
  element.style.removeProperty("--paperclip-mention-project-color");
  element.style.removeProperty("--paperclip-mention-icon-mask");
  element.style.removeProperty("--paperclip-mention-avatar-image");
}

function projectMentionColors(color: string): Pick<CSSProperties, "borderColor" | "backgroundColor" | "color"> {
  const rgb = hexToRgb(color);
  if (!rgb) return {};
  return {
    borderColor: color,
    backgroundColor: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.22)`,
    color: pickTextColorForPillBg(color),
  };
}
