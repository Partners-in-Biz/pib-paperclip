/** The Posts tab badge comes from an uncapped server count, not from the 300-post snapshot (PAR-18001). */
import { describe, expect, it } from "vitest";
import { countNotScheduledDue72h } from "../src/db.js";
import { loadSnapshot } from "../src/service.js";
import { fakeCtx } from "./helpers.js";

const HOUR = 3_600_000;
const NOW = Date.now();
type Row = { id: string; status: string; scheduled_at: number; created_at: number; archived: boolean };

/** 320 posts; the one due in 10 h is the OLDEST by created_at, so a newest-300 read drops it. */
const ROWS: Row[] = Array.from({ length: 320 }, (_, i) => ({
  id: `p${i}`,
  status: i === 0 ? "draft" : "published",
  scheduled_at: i === 0 ? NOW + 10 * HOUR : NOW - HOUR,
  created_at: i === 0 ? NOW - 1_000_000 : NOW - 1000 * i,
  archived: false,
}));
// Extra rows that must not count: scheduled, beyond 72 h, past, archived.
ROWS.push({ id: "sched", status: "scheduled", scheduled_at: NOW + HOUR, created_at: NOW, archived: false });
ROWS.push({ id: "far", status: "draft", scheduled_at: NOW + 100 * HOUR, created_at: NOW, archived: false });
ROWS.push({ id: "past", status: "review", scheduled_at: NOW - HOUR, created_at: NOW, archived: false });
ROWS.push({ id: "arch", status: "approved", scheduled_at: NOW + HOUR, created_at: NOW, archived: true });

/** Evaluates the count statement the way Postgres would, from the clauses the SQL carries. */
function answer(sql: string): unknown[] {
  if (/count\(\*\) AS n/.test(sql)) {
    expect(sql).not.toMatch(/\bLIMIT\b/i);
    expect(sql).toContain("archived_at IS NULL");
    expect(sql).toContain("status IN ('draft', 'review', 'approved')");
    expect(sql).toContain("status = 'scheduled' AND NOT EXISTS");
    expect(sql).toContain("interval '72 hours'");
    const n = ROWS.filter((r) => ["draft", "review", "approved"].includes(r.status) && !r.archived && r.scheduled_at > NOW && r.scheduled_at <= NOW + 72 * HOUR).length;
    return [{ n: String(n) }];
  }
  if (/FROM .*\.posts WHERE/.test(sql) && /LIMIT/.test(sql)) return []; // the capped list is irrelevant to the count
  return [];
}

describe("notScheduledDue72h", () => {
  it("counts the oldest due draft among 320 posts, and nothing it should not", async () => {
    const ctx = fakeCtx({}, { queryResult: (sql) => answer(sql) });
    expect(await countNotScheduledDue72h(ctx, "co", null)).toBe(1);
  });

  it("is scoped: org posts of the scope, or the viewer's own posts in My Social", async () => {
    const ctx = fakeCtx({}, { queryResult: (sql) => answer(sql) });
    await countNotScheduledDue72h(ctx, "co", null);
    await countNotScheduledDue72h(ctx, "co", null, "u1");
    const [org, mine] = ctx.fakeDb.queries;
    expect(org!.sql).toContain("scope = 'org'");
    expect(mine!.sql).toContain("scope = 'personal'");
    expect(mine!.params).toContain("u1");
  });

  it("the snapshot carries it", async () => {
    const ctx = fakeCtx({}, { queryResult: (sql) => answer(sql) });
    const viewer = { companyId: "co", userId: "u1", agentId: null, runId: null, isAgent: false };
    const snap = await loadSnapshot(ctx, viewer, { space: "me" });
    expect(snap.notScheduledDue72h).toBe(1);
  });
});
