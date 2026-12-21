import { describe, expect, it } from "vitest";
import { publicAccount } from "../src/accounts.js";
import { updateAccountRecord } from "../src/service.js";
import { fakeCtx } from "./helpers.js";

const person = { companyId: "co", userId: "u1", agentId: null, runId: null, isAgent: false };
const row = (over: Record<string, unknown> = {}) => ({
  id: "a1", company_id: "co", platform: "x", display_name: "Wrong account", scope: "org", owner_user_id: null, status: "disabled", meta: {}, manual: false, token_enc: null, ...over,
});

describe("hidden accounts", () => {
  it("hides only a disconnected account", () => {
    expect(publicAccount(row({ meta: { hidden: true } }) as never).hidden).toBe(true);
    expect(publicAccount(row({ status: "connected", meta: { hidden: true } }) as never).hidden).toBe(false);
  });

  it("refuses to hide a connected account", async () => {
    const ctx = fakeCtx({}, { queryResult: (sql) => (sql.includes(".accounts") ? [row({ status: "connected" })] : []) });
    await expect(updateAccountRecord(ctx, person, { accountId: "a1", hidden: true })).rejects.toThrow(/Disconnect Wrong account first/);
    expect(ctx.fakeDb.executes).toHaveLength(0);
  });

  it("says a live X token renews itself, and a LinkedIn one only after a refresh has worked", () => {
    const live = { status: "connected", token_enc: "sealed" };
    expect(publicAccount(row(live) as never).autoRenews).toBe(true);
    expect(publicAccount(row({ ...live, platform: "linkedin" }) as never).autoRenews).toBe(false);
    expect(publicAccount(row({ ...live, platform: "linkedin", last_refreshed_at: "2026-12-21T06:00:00Z" }) as never).autoRenews).toBe(true);
    expect(publicAccount(row() as never).autoRenews).toBe(false);
  });
});
