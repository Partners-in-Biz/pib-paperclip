import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  companies,
  createDb,
  issueComments,
  issueExternalShares,
  issuePartnerComments,
  issues,
  projectPartnerShares,
  projectPartnerTaskRequests,
  projects,
} from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { companyPortabilityService } from "../services/company-portability.js";
import { deleteCompany } from "../services/company-deletion.js";

// M4 stage 0 (PAR-16427, plan PAR-16416 section 8 row 0): the four new tables
// must not break company deletion (none of them is in company-deletion.ts; the
// rows go through their foreign keys) and must stay out of company export.

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

const PARTNER_COMMENT_MARKER = "partner-comment-marker-7f3a";
const TASK_REQUEST_MARKER = "partner-proposal-marker-2c9e";
const SHARED_COPY_MARKER = "shared-copy-marker-91bd";

describePostgres("partner shared projects schema (stage 0)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("partner-shared-projects-schema-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  /** A host with a project shared to a partner, and one row in each of the four new tables. */
  async function fixture() {
    const hostId = randomUUID(), partnerId = randomUUID();
    await db.insert(companies).values([
      { id: hostId, name: "Host Co", issuePrefix: `H${hostId.slice(0, 5).toUpperCase()}` },
      { id: partnerId, name: "Partner Co", issuePrefix: `P${partnerId.slice(0, 5).toUpperCase()}` },
    ]);
    const [project] = await db.insert(projects).values({ companyId: hostId, name: "Shared work" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: hostId, projectId: project!.id, title: "Shared task",
      status: "todo", externalVisibility: "shared" }).returning();
    const [comment] = await db.insert(issueComments).values({ companyId: hostId, issueId: issue!.id, authorUserId: "host-user",
      authorType: "user", body: "Host shared comment", visibility: "shared", externalSharedProjectId: project!.id }).returning();
    const [share] = await db.insert(projectPartnerShares).values({ companyId: hostId, projectId: project!.id,
      partnerCompanyId: partnerId, partnerLinkId: "link-1", role: "collaborator", status: "active" }).returning();
    await db.insert(issueExternalShares).values({ issueId: issue!.id, companyId: hostId, projectId: project!.id,
      sharedTitle: SHARED_COPY_MARKER, sharedByUserId: "host-user", proposedByCompanyId: partnerId });
    const [partnerComment] = await db.insert(issuePartnerComments).values({ companyId: hostId, issueId: issue!.id,
      shareId: share!.id, authorUserId: "partner-user", body: PARTNER_COMMENT_MARKER }).returning();
    const [request] = await db.insert(projectPartnerTaskRequests).values({ companyId: hostId, shareId: share!.id,
      authorUserId: "partner-user", title: TASK_REQUEST_MARKER, priority: "medium", status: "accepted",
      acceptedIssueId: issue!.id }).returning();
    return { hostId, partnerId, project: project!, issue: issue!, comment: comment!, share: share!,
      partnerComment: partnerComment!, request: request! };
  }

  async function newTableRows(f: Awaited<ReturnType<typeof fixture>>) {
    return {
      shares: await db.select().from(projectPartnerShares).where(eq(projectPartnerShares.id, f.share.id)),
      externalShares: await db.select().from(issueExternalShares).where(eq(issueExternalShares.issueId, f.issue.id)),
      partnerComments: await db.select().from(issuePartnerComments).where(eq(issuePartnerComments.id, f.partnerComment.id)),
      requests: await db.select().from(projectPartnerTaskRequests).where(eq(projectPartnerTaskRequests.id, f.request.id)),
    };
  }

  it("deletes the host company with rows in all four new tables", async () => {
    const f = await fixture();
    expect(await deleteCompany(db, f.hostId)).toMatchObject({ id: f.hostId });
    expect(await newTableRows(f)).toEqual({ shares: [], externalShares: [], partnerComments: [], requests: [] });
    expect(await db.select().from(issues).where(eq(issues.id, f.issue.id))).toEqual([]);
    expect(await db.select({ id: companies.id }).from(companies).where(eq(companies.id, f.partnerId))).toEqual([{ id: f.partnerId }]);
  });

  it("deletes the partner company with rows in all four new tables and leaves the host's task", async () => {
    const f = await fixture();
    expect(await deleteCompany(db, f.partnerId)).toMatchObject({ id: f.partnerId });
    const rows = await newTableRows(f);
    expect(rows.shares).toEqual([]);
    expect(rows.partnerComments).toEqual([]);
    expect(rows.requests).toEqual([]);
    // The shared copy belongs to the host task; only the proposer reference goes.
    expect(rows.externalShares).toMatchObject([{ issueId: f.issue.id, proposedByCompanyId: null }]);
    expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.id, f.issue.id))).toEqual([{ id: f.issue.id }]);
    expect(await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.id, f.comment.id)))
      .toEqual([{ id: f.comment.id }]);
  });

  it("round-trips export and import with the new columns and exports nothing from the partner-input tables", async () => {
    const f = await fixture();
    const portability = companyPortabilityService(db);
    const exported = await portability.exportBundle(
      f.hostId,
      { include: { company: true, agents: false, projects: true, issues: true, skills: false } },
      { readScope: { issues: "system", projects: "system" } },
    );
    const bundleText = JSON.stringify(exported.files);
    expect(bundleText).toContain("Shared task");
    expect(bundleText).toContain("Host shared comment");
    expect(bundleText).not.toContain(PARTNER_COMMENT_MARKER);
    expect(bundleText).not.toContain(TASK_REQUEST_MARKER);
    expect(bundleText).not.toContain(SHARED_COPY_MARKER);

    const imported = await portability.importBundle(
      {
        source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
        include: { company: true, agents: false, projects: true, issues: true },
        target: { mode: "new_company", newCompanyName: "Imported Host Co" },
        collisionStrategy: "rename",
      },
      "importing-user",
    );
    const importedId = imported.company.id;
    const importedIssues = await db.select({ id: issues.id, title: issues.title, externalVisibility: issues.externalVisibility })
      .from(issues).where(eq(issues.companyId, importedId));
    expect(importedIssues.filter((row) => row.title === "Shared task")).toHaveLength(1);
    // A mark is about one host and partner pair; an imported company starts with none.
    expect(importedIssues.every((row) => row.externalVisibility === "internal")).toBe(true);
    const importedComments = await db.select({ body: issueComments.body, visibility: issueComments.visibility,
      externalSharedProjectId: issueComments.externalSharedProjectId }).from(issueComments)
      .where(eq(issueComments.companyId, importedId));
    expect(importedComments).toContainEqual({ body: "Host shared comment", visibility: "internal", externalSharedProjectId: null });
    const importedIssueIds = importedIssues.map((row) => row.id);
    expect(await db.select().from(projectPartnerShares).where(eq(projectPartnerShares.companyId, importedId))).toEqual([]);
    expect(await db.select().from(issueExternalShares).where(inArray(issueExternalShares.issueId, importedIssueIds))).toEqual([]);
    expect(await db.select().from(issuePartnerComments).where(eq(issuePartnerComments.companyId, importedId))).toEqual([]);
    expect(await db.select().from(projectPartnerTaskRequests).where(eq(projectPartnerTaskRequests.companyId, importedId))).toEqual([]);
  });
});
