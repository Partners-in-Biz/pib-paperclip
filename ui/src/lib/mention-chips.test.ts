// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { appearanceForPalette, agentAvatarUrl, legacyAgentAppearance } from "@paperclipai/shared";
import { applyMentionChipDecoration, clearMentionChipDecoration, mentionChipInlineStyle, parseMentionChipHref } from "./mention-chips";

describe("agent mention avatars", () => {
  it("uses the agent's selected appearance instead of the saved legacy icon", () => {
    const appearance = appearanceForPalette("electric-grove");
    const style = mentionChipInlineStyle({ kind: "agent", agentId: "agent", icon: "code", appearance });
    expect(style).toEqual({ "--paperclip-mention-avatar-image": `url("${agentAvatarUrl(appearance, 16, 2)}")` });
  });

  it("keeps old icon-bearing mentions readable with the agent's stable default avatar", () => {
    const parsed = parseMentionChipHref("agent://agent-old?icon=crown");
    expect(parsed?.kind).toBe("agent");
    expect(mentionChipInlineStyle(parsed!)).toEqual({
      "--paperclip-mention-avatar-image": `url("${agentAvatarUrl(legacyAgentAppearance("agent-old"), 16, 2)}")`,
    });
  });

  it("clears the avatar and any old icon decoration when an anchor stops being a mention", () => {
    const anchor = document.createElement("a");
    anchor.style.setProperty("--paperclip-mention-icon-mask", "old-icon");
    applyMentionChipDecoration(anchor, { kind: "agent", agentId: "agent", icon: "code" });
    expect(anchor.style.getPropertyValue("--paperclip-mention-icon-mask")).toBe("");
    expect(anchor.style.getPropertyValue("--paperclip-mention-avatar-image")).toContain("/api/agent-avatars/");
    clearMentionChipDecoration(anchor);
    expect(anchor.hasAttribute("data-mention-kind")).toBe(false);
    expect(anchor.style.getPropertyValue("--paperclip-mention-avatar-image")).toBe("");
  });

  it("parses and decorates canvas, note, and plugin entity mention chips", () => {
    const canvas = parseMentionChipHref("canvas://board-1");
    expect(canvas).toEqual({ kind: "canvas", canvasId: "board-1" });

    const note = parseMentionChipHref("note://note-2");
    expect(note).toEqual({ kind: "note", noteId: "note-2" });

    const entity = parseMentionChipHref("entity://partnersinbiz.studio/card-studio/st-3?href=%2Fstudio-canvas%3Fcanvas%3Dst-3");
    expect(entity).toEqual({
      kind: "entity",
      pluginKey: "partnersinbiz.studio",
      entityKind: "card-studio",
      entityId: "st-3",
      href: "/studio-canvas?canvas=st-3",
    });

    const anchor = document.createElement("a");
    applyMentionChipDecoration(anchor, entity!);
    expect(anchor.dataset.mentionKind).toBe("entity");
    expect(anchor.dataset.mentionEntityPrefix).toBe("studio");
    expect(anchor.classList.contains("paperclip-mention-chip--entity")).toBe(true);
    clearMentionChipDecoration(anchor);
    expect(anchor.dataset.mentionKind).toBeUndefined();
    expect(anchor.dataset.mentionEntityPrefix).toBeUndefined();

    const doc = parseMentionChipHref("doc://doc-9?href=%2FPAP%2Fissues%2FPAP-1%23document-plan");
    expect(doc).toEqual({
      kind: "doc",
      documentId: "doc-9",
      href: "/PAP/issues/PAP-1#document-plan",
    });
    applyMentionChipDecoration(anchor, doc!);
    expect(anchor.dataset.mentionKind).toBe("doc");
    expect(anchor.classList.contains("paperclip-mention-chip--doc")).toBe(true);

    const artifact = parseMentionChipHref("artifact://attachment/att-7?href=%2FPAP%2Fissues%2FPAP-1%23attachment-att-7");
    expect(artifact).toEqual({
      kind: "artifact",
      source: "attachment",
      artifactId: "att-7",
      href: "/PAP/issues/PAP-1#attachment-att-7",
    });
    applyMentionChipDecoration(anchor, artifact!);
    expect(anchor.dataset.mentionKind).toBe("artifact");
    expect(anchor.classList.contains("paperclip-mention-chip--artifact")).toBe(true);
    clearMentionChipDecoration(anchor);
    expect(anchor.classList.contains("paperclip-mention-chip--artifact")).toBe(false);
  });
});
