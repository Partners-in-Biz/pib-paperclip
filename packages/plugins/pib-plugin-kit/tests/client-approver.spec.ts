/**
 * The kit's shared approver by kind class (G11, PAR-15255 3.5): a `his` kind about his company goes to the limited
 * person whose company it is; the same kind about another company, an `owner` kind and an unlisted kind keep the owner.
 */
import { describe, expect, it } from "vitest";
import { approvalClassOf, clientApproverUserId, copyClientApproverUserId, type ApprovalClasses } from "../src/index.js";
import { ADMIN, CO, JAN, OWNER, clientApproverCtx } from "./helpers/client-approver-ctx.js";

const CLASSES: ApprovalClasses = { his: ["growth_review", "care"], owner: ["launch", "care_legal"] };
const ask = (ctx: ReturnType<typeof clientApproverCtx>, kind: string, scope: { kind: "company" | "contact"; id: string } | null, requesterUserId?: string | null) =>
  copyClientApproverUserId(ctx, "plugin_x", { companyId: CO, kind, classes: CLASSES, scope, requesterUserId });

describe("approvalClassOf", () => {
  it("lists his kinds, and everything else (owner kinds, unlisted) is the owner's", () => {
    expect(approvalClassOf("growth_review", CLASSES)).toBe("his");
    expect(approvalClassOf("launch", CLASSES)).toBe("owner");
    expect(approvalClassOf("never-heard-of", CLASSES)).toBe("owner");
    expect(approvalClassOf("x", { his: ["x"], owner: ["x"] })).toBe("owner");
  });
});

describe("copyClientApproverUserId on enforce", () => {
  it("a his kind about his company goes to him, by company or by one of its contacts", async () => {
    const ctx = clientApproverCtx();
    expect(await ask(ctx, "growth_review", { kind: "company", id: "acme" })).toBe(JAN);
    expect(await ask(ctx, "growth_review", { kind: "contact", id: "ada" })).toBe(JAN);
  });

  it("the same kind about company C (another's) goes to the owner (null: today's chain)", async () => {
    const ctx = clientApproverCtx();
    expect(await ask(ctx, "growth_review", { kind: "company", id: "other" })).toBeNull();
    expect(await ask(ctx, "growth_review", { kind: "contact", id: "nobody" })).toBeNull();
  });

  it("an owner kind about his company, an unlisted kind and the company's own work go to the owner", async () => {
    const ctx = clientApproverCtx();
    expect(await ask(ctx, "launch", { kind: "company", id: "acme" })).toBeNull();
    expect(await ask(ctx, "care_legal", { kind: "company", id: "acme" })).toBeNull();
    expect(await ask(ctx, "unlisted", { kind: "company", id: "acme" })).toBeNull();
    expect(await ask(ctx, "growth_review", null)).toBeNull();
  });

  it("the person who asked is tried first, but only when the company is his: the owner or admin asking changes nothing", async () => {
    const ctx = clientApproverCtx();
    expect(await ask(ctx, "growth_review", { kind: "company", id: "acme" }, JAN)).toBe(JAN);
    expect(await ask(ctx, "growth_review", { kind: "company", id: "acme" }, OWNER)).toBe(JAN);
    expect(await ask(ctx, "growth_review", { kind: "company", id: "acme" }, ADMIN)).toBe(JAN);
    expect(await ask(ctx, "growth_review", { kind: "company", id: "other" }, JAN)).toBeNull();
  });

  it("a manager who is an owner or admin, has no grant, or is suspended keeps the owner route", async () => {
    expect(await ask(clientApproverCtx({ jan: { role: "admin" } }), "growth_review", { kind: "company", id: "acme" })).toBeNull();
    expect(await ask(clientApproverCtx({ jan: { grant: false } }), "growth_review", { kind: "company", id: "acme" })).toBeNull();
  });

  it("a failed read is today's route, never an error", async () => {
    const ctx = clientApproverCtx();
    ctx.access.members.list = async () => {
      throw new Error("members down");
    };
    expect(await ask(ctx, "growth_review", { kind: "company", id: "acme" })).toBeNull();
    const broken = clientApproverCtx();
    broken.db.query = async () => {
      throw new Error("db down");
    };
    expect(await ask(broken, "growth_review", { kind: "contact", id: "ada" })).toBeNull();
  });
});

describe("switch off, report or no row: byte-identical to today (never moves an approval)", () => {
  it.each([["off"], ["report"], [null]] as const)("mode %s", async (mode) => {
    expect(await ask(clientApproverCtx({ mode }), "growth_review", { kind: "company", id: "acme" })).toBeNull();
  });
});

describe("off, report and no row read nothing from the CRM copy (contact scope: the case that queries)", () => {
  it.each([["off"], ["report"], [null]] as const)("mode %s", async (mode) => {
    const ctx = clientApproverCtx({ mode });
    const seen: string[] = [];
    const query = ctx.db.query.bind(ctx.db);
    ctx.db.query = (async (sql: string, params?: unknown[]) => (seen.push(sql), query(sql, params))) as never;
    expect(await ask(ctx, "growth_review", { kind: "contact", id: "ada" })).toBeNull();
    expect(seen).toEqual([]);
  });

  it("enforce does read it (the spy sees the contact query)", async () => {
    const ctx = clientApproverCtx();
    const seen: string[] = [];
    const query = ctx.db.query.bind(ctx.db);
    ctx.db.query = (async (sql: string, params?: unknown[]) => (seen.push(sql), query(sql, params))) as never;
    expect(await ask(ctx, "growth_review", { kind: "contact", id: "ada" })).toBe(JAN);
    expect(seen.some((s) => /crm_contacts/.test(s))).toBe(true);
  });
});

describe("clientApproverUserId", () => {
  it("names no company: null without reading anything", async () => {
    const ctx = clientApproverCtx();
    expect(await clientApproverUserId(ctx, { companyId: CO, kind: "growth_review", classes: CLASSES, crmCompanyIds: [], managersOf: async () => [JAN], managedBy: async () => ["acme"] })).toBeNull();
  });
});
