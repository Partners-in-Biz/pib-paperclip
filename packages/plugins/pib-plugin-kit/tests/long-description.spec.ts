import { describe, expect, it } from "vitest";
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
  it("creates a capped issue and saves the whole text as a document", async () => {
    const fake = fakeCtx({ companies: { "co-1": { name: "Co", issuePrefix: "TST" } } });
    const docs: any[] = [];
    (fake.ctx.issues as any).documents = { upsert: async (input: any) => { docs.push(input); return input; } };
    const body = longBody(150);
    const result = await createWorkIssue(fake.ctx, { companyId: "co-1", title: "T", description: body, wake: false });
    expect(fake.issues[0].description!.length).toBeLessThanOrEqual(3000);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ issueId: result.id, companyId: "co-1", key: FULL_DESCRIPTION_KEY, body });
  });
  it("still creates the issue when the document cannot be saved", async () => {
    const fake = fakeCtx({ companies: { "co-1": { name: "Co", issuePrefix: "TST" } } });
    (fake.ctx.issues as any).documents = { upsert: async () => { throw new Error("no capability"); } };
    await createWorkIssue(fake.ctx, { companyId: "co-1", title: "T", description: longBody(150), wake: false });
    expect(fake.issues).toHaveLength(1);
    expect(fake.issues[0].description!.length).toBeLessThanOrEqual(3000);
  });
  it("saveFullDescription reports false when documents are unavailable", async () => {
    const fake = fakeCtx();
    expect(await saveFullDescription(fake.ctx, "i", "c", "x")).toBe(false);
  });
});
