import { describe, expect, it, vi } from "vitest";
import {
  buildArtifactMentionHref,
  buildCanvasMentionHref,
  buildDocMentionHref,
  buildEntityMentionHref,
  buildNoteMentionHref,
} from "@paperclipai/shared";
import { buildReferencedEntitiesMarkdown } from "./referenced-entity-context.js";

const mockAgentRunCanvasLevel = vi.fn();
vi.mock("./planning-canvas-access.js", () => ({
  agentRunCanvasLevel: (...args: unknown[]) => mockAgentRunCanvasLevel(...args),
  writePlanningCanvasAgentGrant: vi.fn(),
}));

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const CANVAS_ID = "33333333-3333-4333-8333-333333333333";
const NOTE_ID = "44444444-4444-4444-8444-444444444444";
const DOC_ID = "55555555-5555-4555-8555-555555555555";
const WORK_PRODUCT_ID = "66666666-6666-4666-8666-666666666666";
const ATTACHMENT_ID = "77777777-7777-4777-8777-777777777777";
const ISSUE_ID = "88888888-8888-4888-8888-888888888888";

function makeFakeDb(rowsByCall: unknown[][]) {
  let index = 0;
  const makeQuery = () => {
    const q: { innerJoin: () => typeof q; where: () => Promise<unknown[]> } = {
      innerJoin: () => q,
      where: async () => rowsByCall[index++] ?? [],
    };
    return q;
  };
  return {
    select: () => ({
      from: () => makeQuery(),
    }),
  } as unknown as Parameters<typeof buildReferencedEntitiesMarkdown>[0];
}

describe("buildReferencedEntitiesMarkdown", () => {
  it("returns null when no references are present", async () => {
    const db = makeFakeDb([]);
    const result = await buildReferencedEntitiesMarkdown(db, {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "user-1",
      sources: [{ body: "Plain message without mentions", authorUserId: "user-1" }],
    });
    expect(result).toBeNull();
  });

  it("includes canvas API instructions, owner-authored note body, and plugin tool hints", async () => {
    mockAgentRunCanvasLevel.mockResolvedValueOnce("edit");
    const db = makeFakeDb([
      [
        {
          id: CANVAS_ID,
          companyId: COMPANY_ID,
          userId: "user-1",
          scope: "project",
          projectId: "proj-1",
          memberAccess: "edit",
          title: "Launch Plan",
        },
      ],
      [
        {
          id: NOTE_ID,
          userId: "user-1",
          title: "Campaign Brief",
          body: "Focus on Q3 hero assets.",
          tags: ["q3"],
        },
      ],
    ]);

    const canvasHref = buildCanvasMentionHref(CANVAS_ID);
    const noteHref = buildNoteMentionHref(NOTE_ID);
    const studioHref = buildEntityMentionHref({
      pluginKey: "partnersinbiz.studio",
      entityKind: "card-studio",
      entityId: "studio-9",
      href: "/studio-canvas?canvas=studio-9",
    });
    const crmHref = buildEntityMentionHref({
      pluginKey: "partnersinbiz.crm",
      entityKind: "card-company",
      entityId: "comp-7",
      href: "/crm?company=comp-7",
    });

    const md = await buildReferencedEntitiesMarkdown(db, {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "user-1",
      sources: [
        {
          body: `Update [@canvas:Launch Plan](${canvasHref}) using [@note:Campaign Brief](${noteHref}), [@studio:Ad Board](${studioHref}) and [@company:Acme](${crmHref})`,
          authorUserId: "user-1",
        },
      ],
    });

    expect(md).toContain("Referenced workspace items:");
    expect(md).toContain(`Planning Canvas "Launch Plan"`);
    expect(md).toContain(`/api/companies/${COMPANY_ID}/planning-canvases/${CANVAS_ID}/ops`);
    expect(md).toContain(`Personal Note "Campaign Brief"`);
    expect(md).toContain("Focus on Q3 hero assets.");
    expect(md).toContain(`/api/companies/${COMPANY_ID}/personal-notes/${NOTE_ID}`);
    expect(md).toContain("`canvas-get`");
    expect(md).toContain("`canvas-update`");
    expect(md).toContain("`get-company`");
  });

  it("does not leak personal note content when referenced by someone other than the note owner", async () => {
    const db = makeFakeDb([
      [
        {
          id: NOTE_ID,
          userId: "owner-alice",
          title: "Secret Note",
          body: "Private credentials or thoughts",
          tags: [],
        },
      ],
    ]);

    const noteHref = buildNoteMentionHref(NOTE_ID);
    const md = await buildReferencedEntitiesMarkdown(db, {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "other-bob",
      sources: [{ body: `Read [@note:Secret](${noteHref})`, authorUserId: "other-bob" }],
    });

    expect(md).toBeNull();
  });

  it("does not leak board title when agent has no access to the referenced canvas", async () => {
    mockAgentRunCanvasLevel.mockResolvedValueOnce("none");
    const db = makeFakeDb([
      [
        {
          id: CANVAS_ID,
          companyId: COMPANY_ID,
          userId: "owner-alice",
          scope: "personal",
          projectId: null,
          memberAccess: "none",
          title: "Confidential Board",
        },
      ],
    ]);

    const canvasHref = buildCanvasMentionHref(CANVAS_ID);
    const md = await buildReferencedEntitiesMarkdown(db, {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "other-bob",
      sources: [{ body: `Check [@canvas:X](${canvasHref})`, authorUserId: "other-bob" }],
    });

    expect(md).toContain(`Planning Canvas \`${CANVAS_ID}\``);
    expect(md).toContain("currently has no access");
    expect(md).not.toContain("Confidential Board");
  });

  it("hydrates referenced documents and artifacts with API hints and fenced content", async () => {
    const db = makeFakeDb([
      [
        {
          documentId: DOC_ID,
          title: "Growth Partner model plan",
          latestBody: "# Growth Partner Plan\nTier 1 revenue share.",
          key: "partner-model-plan.md",
          issueId: ISSUE_ID,
          issueIdentifier: "PAP-90",
          issueTitle: "Partner model planning",
        },
      ],
      [
        {
          id: WORK_PRODUCT_ID,
          title: "Launch Deck PDF",
          summary: "Final Q4 partner deck",
          url: null,
          metadata: {
            attachmentId: ATTACHMENT_ID,
            contentType: "application/pdf",
            contentPath: `/api/attachments/${ATTACHMENT_ID}/content`,
          },
          issueId: ISSUE_ID,
          issueIdentifier: "PAP-90",
          issueTitle: "Partner model planning",
        },
      ],
      [
        {
          id: ATTACHMENT_ID,
          originalFilename: "hero.png",
          contentType: "image/png",
          byteSize: 42000,
          issueId: ISSUE_ID,
          issueIdentifier: "PAP-90",
          issueTitle: "Partner model planning",
        },
      ],
    ]);

    const docHref = buildDocMentionHref({
      documentId: DOC_ID,
      href: "/PAP/issues/PAP-90#document-partner-model-plan.md",
    });
    const wpHref = buildArtifactMentionHref({
      source: "work_product",
      artifactId: WORK_PRODUCT_ID,
      href: `/PAP/issues/PAP-90#work-product-${WORK_PRODUCT_ID}`,
    });
    const attHref = buildArtifactMentionHref({
      source: "attachment",
      artifactId: ATTACHMENT_ID,
      href: `/PAP/issues/PAP-90#attachment-${ATTACHMENT_ID}`,
    });

    const md = await buildReferencedEntitiesMarkdown(db, {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "user-1",
      sources: [
        {
          body: `Use [@doc:Growth Partner model plan](${docHref}), [@artifact:Launch Deck PDF](${wpHref}), and [@artifact:hero.png](${attHref})`,
          authorUserId: "user-1",
        },
      ],
    });

    expect(md).toContain(`Document "Growth Partner model plan"`);
    expect(md).toContain("Tier 1 revenue share.");
    expect(md).toContain(`/api/issues/${ISSUE_ID}/documents/partner-model-plan.md`);
    expect(md).toContain(`Artifact "Launch Deck PDF"`);
    expect(md).toContain("Final Q4 partner deck");
    expect(md).toContain(`Artifact "hero.png"`);
    expect(md).toContain(`/api/attachments/${ATTACHMENT_ID}/content`);
  });
});
