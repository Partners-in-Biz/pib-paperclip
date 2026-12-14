/** The get-cadence entry point with an account scope (PAR-19664): excluded accounts show no target and no free slots. */
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";

vi.mock("../src/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config.js")>()),
  loadSocialConfig: async () => ({ timezone: "Africa/Johannesburg" }),
}));

const { cadenceView } = await import("../src/cadence-record.js");
const { cadenceSummary, normalizeCadence } = await import("../src/cadence.js");

const NOW = new Date("2026-11-17T04:00:00Z");
const acct = (id: string, platform: string, name: string) => ({ id, platform, display_name: name, client_kind: null, client_ref: null });
const ctx = {
  db: { namespace: "plugin_social", query: async (sql: string) => (sql.includes(".posts p") ? [] : [acct("a1", "facebook", "PIB"), acct("a2", "instagram", "IG"), acct("x1", "linkedin", "Peet")]) },
} as unknown as PluginContext;
const make = (extra: Record<string, unknown> = {}) => normalizeCadence({ postsPerDay: 3, windowStart: "08:00", windowEnd: "18:00", lookaheadDays: 1, ...extra }, "u1", NOW);

describe("cadenceView with an account scope", () => {
  it("counts only the in-scope accounts: excluded ones have no target and no free slots", async () => {
    const view = await cadenceView(ctx, "co", null, make({ accountIds: ["a1", "a2"] }), NOW);
    expect(view.days[0]!.accounts.map((a) => a.id)).toEqual(["a1", "a2"]);
    const free = view.days.flatMap((d) => d.free.flatMap((f) => f.accountIds));
    expect(free).not.toContain("x1");
    expect(free.length).toBe(2 * 3 * view.days.length);
    expect(view.summary).toContain("2 chosen accounts");
  });

  it("an empty scope counts every connected account, as before", async () => {
    const view = await cadenceView(ctx, "co", null, make(), NOW);
    expect(view.days[0]!.accounts.map((a) => a.id)).toEqual(["a1", "a2", "x1"]);
    expect(view.summary).toContain("on every account");
  });
});

describe("accountIds on a cadence", () => {
  it("is trimmed, de-duplicated and stripped of blanks and non-strings", () => {
    expect(make({ accountIds: [" a1 ", "a1", "", "  ", 5, "a2"] }).accountIds).toEqual(["a1", "a2"]);
    expect(make({ accountIds: "a1" }).accountIds).toEqual([]);
  });
  it("the summary says 1 chosen account, N chosen accounts, or every account", () => {
    expect(cadenceSummary(make({ accountIds: ["a1"] }))).toContain("on 1 chosen account");
    expect(cadenceSummary(make({ accountIds: ["a1"] }))).not.toContain("1 chosen accounts");
    expect(cadenceSummary(make({ accountIds: ["a1", "a2", "a3"] }))).toContain("on 3 chosen accounts");
    expect(cadenceSummary(make())).toContain("on every account");
  });
});
