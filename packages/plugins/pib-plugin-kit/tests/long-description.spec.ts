import { describe, expect, it, vi } from "vitest";
import { capDescription, createWorkIssue, FULL_DESCRIPTION_KEY, MAX_ISSUE_DESCRIPTION, saveFullDescription } from "../src/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const longBody = (lines: number) => ["## Summary", "3 items need you", ...Array.from({ length: lines }, (_, i) => `| row ${i} | ${"detail ".repeat(12)} |`)].join("\n");

describe("capDescription", () => {
  it("leaves a short description alone", () => {
    expect(capDescription("short")).toEqual({ description: "short", full: null });
    expect(capDescription(undefined)).toEqual({ description: undefined, full: null });
  });
  it("cuts a long one at a line boundary, under the cap, with a pointer", () => {
    const body = longBody(200);
    expect(body.length).toBeGreaterThan(12000);
    const { description, full } = capDescription(body);
    expect(description!.length).toBeLessThanOrEqual(MAX_ISSUE_DESCRIPTION);
    expect(description).toContain(FULL_DESCRIPTION_KEY);
    expect(description!.startsWith("## Summary\n3 items need you")).toBe(true);
    expect(full).toBe(body);
    // the kept part ends on a whole row
    expect(description!.split("\n").filter((l) => l.startsWith("| row")).every((l) => l.endsWith("|"))).toBe(true);
  });
  it("hard-cuts a single huge line", () => {
    expect(capDescription("x".repeat(9000)).description!.length).toBeLessThanOrEqual(MAX_ISSUE_DESCRIPTION);
  });
});

describe("createWorkIssue with a long description", () => {
  const make = () => fakeCtx({ companies: { "co-1": { name: "Co", issuePrefix: "TST" } } });

  it("creates a capped issue and saves the whole text as a document", async () => {
    const fake = make();
    const body = longBody(150);
    const result = await createWorkIssue(fake.ctx, { companyId: "co-1", title: "T", description: body, wake: false, capLongDescription: true });
    expect(fake.issues[0]!.description!.length).toBeLessThanOrEqual(3000);
    expect(fake.documents.get(`${result.id}:${FULL_DESCRIPTION_KEY}`)).toBe(body);
  });
  it("leaves a long description alone unless the caller opts in", async () => {
    const fake = make();
    const body = longBody(150);
    await createWorkIssue(fake.ctx, { companyId: "co-1", title: "T", description: body, wake: false });
    expect(fake.issues[0]!.description).toBe(body);
    expect(fake.documents.size).toBe(0);
  });
  it("still creates the issue when the document cannot be saved", async () => {
    const fake = make();
    vi.spyOn(fake.ctx.issues.documents, "upsert").mockRejectedValue(new Error("no capability"));
    await createWorkIssue(fake.ctx, { companyId: "co-1", title: "T", description: longBody(150), wake: false, capLongDescription: true });
    expect(fake.issues).toHaveLength(1);
    expect(fake.issues[0]!.description!.length).toBeLessThanOrEqual(3000);
  });
  it("saveFullDescription reports false when documents are unavailable", async () => {
    const fake = make();
    vi.spyOn(fake.ctx.issues.documents, "upsert").mockRejectedValue(new Error("no capability"));
    expect(await saveFullDescription(fake.ctx, "i", "c", "x")).toBe(false);
  });
});

describe("capDescription with a tail that must survive", () => {
  it("keeps the tail whole after the pointer and returns body + tail as the full text", () => {
    const tail = "\n> Reviewer: give the verdict with `review-campaign-approval`.";
    const body = longBody(200);
    const { description, full } = capDescription(body, MAX_ISSUE_DESCRIPTION, tail);
    expect(description!.length).toBeLessThanOrEqual(MAX_ISSUE_DESCRIPTION);
    expect(description!.endsWith(tail.trim())).toBe(true);
    expect(description).toContain(FULL_DESCRIPTION_KEY);
    expect(full).toBe(`${body}${tail}`);
  });
  it("keeps a tail without a leading line break whole, at the cap", () => {
    const tail = "TAIL-END-MARKER";
    const { description } = capDescription(longBody(200), MAX_ISSUE_DESCRIPTION, tail);
    expect(description!.length).toBeLessThanOrEqual(MAX_ISSUE_DESCRIPTION);
    expect(description!.endsWith(tail)).toBe(true);
  });
  it("joins a short body and a tail without a pointer", () => {
    expect(capDescription("a", 100, "\nb")).toEqual({ description: "a\nb", full: null });
  });
});
