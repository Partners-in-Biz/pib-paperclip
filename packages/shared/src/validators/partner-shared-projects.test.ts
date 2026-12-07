import { describe, expect, it } from "vitest";
import {
  createIssuePartnerCommentSchema,
  createProjectPartnerShareSchema,
  createProjectPartnerTaskRequestSchema,
  setIssueCommentVisibilitySchema,
  setIssueExternalVisibilitySchema,
} from "./partner-shared-projects.js";
import { normalizeIssueCommentVisibility, normalizeIssueExternalVisibility } from "../types/partner-shared-projects.js";

const partnerCompanyId = "8b1e9a52-3c1d-4d7e-9a43-2f9a1d0c6e11";

describe("partner shared projects validators", () => {
  it("never takes a partner link id from the invite body", () => {
    expect(createProjectPartnerShareSchema.safeParse({ partnerCompanyId, role: "viewer" }).success).toBe(true);
    expect(createProjectPartnerShareSchema.safeParse({ partnerCompanyId, role: "viewer", partnerLinkId: "x" }).success).toBe(false);
    expect(createProjectPartnerShareSchema.safeParse({ partnerCompanyId, role: "owner" }).success).toBe(false);
  });

  it("accepts only internal and shared as visibility", () => {
    expect(setIssueExternalVisibilitySchema.safeParse({ externalVisibility: "shared" }).success).toBe(true);
    expect(setIssueExternalVisibilitySchema.safeParse({ externalVisibility: "public" }).success).toBe(false);
    expect(setIssueCommentVisibilitySchema.safeParse({ visibility: "internal" }).success).toBe(true);
    expect(setIssueCommentVisibilitySchema.safeParse({ visibility: "Shared" }).success).toBe(false);
  });

  it("treats every stored value other than exactly shared as internal", () => {
    for (const value of [null, undefined, "", "SHARED", "shared ", "public", 1]) {
      expect(normalizeIssueExternalVisibility(value)).toBe("internal");
      expect(normalizeIssueCommentVisibility(value)).toBe("internal");
    }
    expect(normalizeIssueExternalVisibility("shared")).toBe("shared");
    expect(normalizeIssueCommentVisibility("shared")).toBe("shared");
  });

  it("refuses partner text with control, zero-width or bidirectional characters", () => {
    expect(createIssuePartnerCommentSchema.safeParse({ body: "Line one\nLine\ttwo" }).success).toBe(true);
    for (const bad of ["a\u0007b", "a\u200Bb", "a\u202Eb", "a\u2066b", "a\uFEFFb", "a\u0085b"]) {
      expect(createIssuePartnerCommentSchema.safeParse({ body: bad }).success).toBe(false);
      expect(createProjectPartnerTaskRequestSchema.safeParse({ title: bad, priority: "low" }).success).toBe(false);
    }
    expect(createProjectPartnerTaskRequestSchema.safeParse({ title: "Add a page", priority: "high" }).success).toBe(true);
    expect(createProjectPartnerTaskRequestSchema.safeParse({ title: "Add a page", priority: "urgent" }).success).toBe(false);
  });
});
