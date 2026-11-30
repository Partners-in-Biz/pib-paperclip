import { describe, expect, it } from "vitest";
import { ownerPushedWithin } from "../src/register-w1c-deadlines.js";
import { validateParams } from "./helpers/sql-guard.js";

// The host binds an array param as a list of params, so ANY($n::text[]) fails live.
describe("ownerPushedWithin SQL params", () => {
  it("sends scalar params only (the action list as JSON)", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const ctx = {
      db: {
        query: async (sql: string, params: unknown[]) => {
          seen.push({ sql, params });
          validateParams(sql, params);
          return [{ exists: false }];
        },
      },
    } as any;
    await expect(ownerPushedWithin(ctx, "c1", "i1", new Date())).resolves.toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.sql).toContain("jsonb_array_elements_text($3::jsonb)");
    expect(seen[0]!.params[2]).toBe(JSON.stringify(["push_owner", "create_L4"]));
  });
});
