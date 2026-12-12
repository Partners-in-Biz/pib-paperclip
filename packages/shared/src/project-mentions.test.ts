import { describe, expect, it } from "vitest";
import {
  buildAgentMentionHref,
  buildArtifactMentionHref,
  buildCanvasMentionHref,
  buildDocMentionHref,
  buildEntityMentionHref,
  buildNoteMentionHref,
  buildProjectMentionHref,
  buildRoutineMentionHref,
  buildSkillMentionHref,
  buildUserMentionHref,
  extractAgentMentionIds,
  extractArtifactMentions,
  extractCanvasMentionIds,
  extractDocMentionIds,
  extractDocMentions,
  extractEntityMentions,
  extractNoteMentionIds,
  extractProjectMentionIds,
  extractRoutineMentionIds,
  extractSkillMentionIds,
  extractUserMentionIds,
  normalizeEntityMentionPrefix,
  parseAgentMentionHref,
  parseArtifactMentionHref,
  parseCanvasMentionHref,
  parseDocMentionHref,
  parseEntityMentionHref,
  parseNoteMentionHref,
  parseProjectMentionHref,
  parseRoutineMentionHref,
  parseSkillMentionHref,
  parseUserMentionHref,
} from "./project-mentions.js";

describe("project-mentions", () => {
  it("round-trips project mentions with color metadata", () => {
    const href = buildProjectMentionHref("project-123", "#336699");
    expect(parseProjectMentionHref(href)).toEqual({
      projectId: "project-123",
      color: "#336699",
    });
    expect(extractProjectMentionIds(`[@Paperclip App](${href})`)).toEqual(["project-123"]);
  });

  it("round-trips agent mentions with icon metadata", () => {
    const href = buildAgentMentionHref("agent-123", "code");
    expect(parseAgentMentionHref(href)).toEqual({
      agentId: "agent-123",
      icon: "code",
    });
    expect(extractAgentMentionIds(`[@CodexCoder](${href})`)).toEqual(["agent-123"]);
  });

  it("round-trips user mentions", () => {
    const href = buildUserMentionHref("user-123");
    expect(parseUserMentionHref(href)).toEqual({
      userId: "user-123",
    });
    expect(extractUserMentionIds(`[@Taylor](${href})`)).toEqual(["user-123"]);
  });

  it("round-trips skill mentions with slug metadata", () => {
    const href = buildSkillMentionHref("skill-123", "release-changelog");
    expect(parseSkillMentionHref(href)).toEqual({
      skillId: "skill-123",
      slug: "release-changelog",
    });
    expect(extractSkillMentionIds(`[/release-changelog](${href})`)).toEqual(["skill-123"]);
  });

  it("round-trips routine mentions", () => {
    const href = buildRoutineMentionHref("routine-123");
    expect(parseRoutineMentionHref(href)).toEqual({
      routineId: "routine-123",
    });
    expect(extractRoutineMentionIds(`[/routine:Weekly review](${href})`)).toEqual(["routine-123"]);
  });

  it("round-trips canvas mentions", () => {
    const href = buildCanvasMentionHref("board-123");
    expect(parseCanvasMentionHref(href)).toEqual({
      canvasId: "board-123",
    });
    expect(extractCanvasMentionIds(`[@canvas:Q3 Plan](${href})`)).toEqual(["board-123"]);
  });

  it("round-trips note mentions", () => {
    const href = buildNoteMentionHref("note-123");
    expect(parseNoteMentionHref(href)).toEqual({
      noteId: "note-123",
    });
    expect(extractNoteMentionIds(`[@note:Standup](${href})`)).toEqual(["note-123"]);
  });

  it("round-trips plugin entity mentions and rejects unsafe app hrefs", () => {
    const href = buildEntityMentionHref({
      pluginKey: "partnersinbiz.crm",
      entityKind: "company",
      entityId: "comp-42",
      href: "/crm?company=comp-42",
    });
    expect(parseEntityMentionHref(href)).toEqual({
      pluginKey: "partnersinbiz.crm",
      entityKind: "company",
      entityId: "comp-42",
      href: "/crm?company=comp-42",
    });
    expect(extractEntityMentions(`Check [@company:Acme](${href}) and [@company:Acme](${href})`)).toEqual([
      {
        pluginKey: "partnersinbiz.crm",
        entityKind: "company",
        entityId: "comp-42",
        href: "/crm?company=comp-42",
        label: "@company:Acme",
      },
    ]);

    const unsafe = buildEntityMentionHref({
      pluginKey: "partnersinbiz.studio",
      entityKind: "asset",
      entityId: "asset-1",
      href: "https://evil.example/x",
    });
    expect(parseEntityMentionHref(unsafe)?.href).toBeNull();
    expect(parseEntityMentionHref("entity://partnersinbiz.studio/asset/asset-1?href=//evil.example")?.href).toBeNull();
    expect(normalizeEntityMentionPrefix("card-post")).toBe("post");
    expect(normalizeEntityMentionPrefix("company")).toBe("company");
  });

  it("round-trips doc mentions and rejects unsafe app hrefs", () => {
    const href = buildDocMentionHref({
      documentId: "doc-123",
      href: "/PAP/issues/PAP-42#document-partner-model-plan.md",
    });
    expect(parseDocMentionHref(href)).toEqual({
      documentId: "doc-123",
      href: "/PAP/issues/PAP-42#document-partner-model-plan.md",
    });
    expect(extractDocMentions(`Review [@doc:Growth Partner model plan](${href})`)).toEqual([
      {
        documentId: "doc-123",
        href: "/PAP/issues/PAP-42#document-partner-model-plan.md",
        label: "@doc:Growth Partner model plan",
      },
    ]);
    expect(extractDocMentionIds(`Review [@doc:Plan](${href})`)).toEqual(["doc-123"]);

    const unsafe = buildDocMentionHref({
      documentId: "doc-123",
      href: "https://evil.example/phish",
    });
    expect(parseDocMentionHref(unsafe)?.href).toBeNull();
    expect(parseDocMentionHref("doc://doc-123?href=//evil.example")?.href).toBeNull();
  });

  it("round-trips artifact mentions for all sources and rejects invalid sources", () => {
    const href = buildArtifactMentionHref({
      source: "work_product",
      artifactId: "wp-99",
      href: "/PAP/issues/PAP-42#work-product-wp-99",
    });
    expect(parseArtifactMentionHref(href)).toEqual({
      source: "work_product",
      artifactId: "wp-99",
      href: "/PAP/issues/PAP-42#work-product-wp-99",
    });
    expect(extractArtifactMentions(`See [@artifact:Hero Banner](${href})`)).toEqual([
      {
        source: "work_product",
        artifactId: "wp-99",
        href: "/PAP/issues/PAP-42#work-product-wp-99",
        label: "@artifact:Hero Banner",
      },
    ]);
    expect(parseArtifactMentionHref("artifact://unknown/wp-99")).toBeNull();
    expect(parseArtifactMentionHref("artifact://attachment/att-1?href=javascript:alert(1)")?.href).toBeNull();
  });
});
