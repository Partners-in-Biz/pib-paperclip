import { describe, expect, it } from "vitest";
import type { MemberUsageRow } from "../src/member-usage.js";
import { AccessRefused } from "@partnersinbiz/pib-plugin-ui";
import { deltaText, FORMER_USER, isRefusedForMember, memberLabel, pctChange, share, sortRows, teamAverage, UNATTRIBUTED } from "../src/ui/member-usage-view.js";
import { loadDirectoryChecked } from "../src/ui/people.js";

const row = (userId: string | null, credits: number, previousCredits = 0): MemberUsageRow => ({ userId, credits, previousCredits, providers: [] });

describe("spend by member, page helpers (PAR-16280)", () => {
  it("a refusal hides the section; any other error stays an error", () => {
    // The guard refuses a restricted owner before the handler runs: PERMISSION_DENIED (probed on the real worker).
    expect(isRefusedForMember(new AccessRefused("Your access is restricted", "PERMISSION_DENIED"))).toBe(true);
    // The handler refuses an admin who is not the owner: forbidden.
    expect(isRefusedForMember(new AccessRefused("Only the owner", "forbidden"))).toBe(true);
    expect(isRefusedForMember(new Error("Failed to fetch"))).toBe(false);
    expect(isRefusedForMember(undefined)).toBe(false);
  });

  it("labels: names, Unattributed, Former user only when the directory loaded", () => {
    const names = new Map([["u-1234567890", "Ada"]]);
    expect(memberLabel("u-1234567890", names, true)).toBe("Ada");
    expect(memberLabel(null, names, true)).toBe(UNATTRIBUTED);
    expect(memberLabel("u-gone-123456", names, true)).toBe(FORMER_USER);
    expect(memberLabel("u-gone-123456", new Map(), false)).toBe("u-gone-1");
  });

  it("a failed directory fetch is reported as not loaded, so nobody is called a former user", async () => {
    const real = globalThis.fetch;
    try {
      globalThis.fetch = (async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch;
      expect((await loadDirectoryChecked("c1")).loaded).toBe(false);
      globalThis.fetch = (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch;
      expect((await loadDirectoryChecked("c1")).loaded).toBe(false);
      globalThis.fetch = (async () => ({ ok: true, json: async () => ({ users: [{ principalId: "u1", user: { name: "Ada" } }] }) })) as unknown as typeof fetch;
      const ok = await loadDirectoryChecked("c1");
      expect(ok.loaded).toBe(true);
      expect(ok.names.get("u1")).toBe("Ada");
    } finally {
      globalThis.fetch = real;
    }
  });

  it("deltas and the team average leave Unattributed and non-spenders out", () => {
    expect(pctChange(15, 10)).toBe(50);
    expect(pctChange(5, 0)).toBeNull();
    expect(deltaText(50)).toBe("+50%");
    expect(deltaText(-20.4)).toBe("−20%");
    expect(deltaText(null)).toBe("–");
    expect(teamAverage([row("a", 10), row("b", 20), row(null, 100), row("c", 0)])).toBe(15);
    expect(teamAverage([row(null, 5)])).toBeNull();
    expect(share(25, 100)).toBe(25);
    expect(share(1, 0)).toBe(0);
  });

  it("sorts by any column in both directions", () => {
    const rows = [row("b", 5, 10), row("a", 20, 10), row(null, 1, 0)];
    const label = (r: MemberUsageRow) => (r.userId ?? UNATTRIBUTED);
    expect(sortRows(rows, "credits", "desc", label, 10).map((r) => r.userId)).toEqual(["a", "b", null]);
    expect(sortRows(rows, "credits", "asc", label, 10).map((r) => r.userId)).toEqual([null, "b", "a"]);
    expect(sortRows(rows, "member", "asc", label, 10).map((r) => r.userId)).toEqual(["a", "b", null]);
    expect(sortRows(rows, "change", "desc", label, 10).map((r) => r.userId)).toEqual(["a", "b", null]);
    expect(sortRows(rows, "average", "desc", label, 10).map((r) => r.userId)).toEqual(["a", "b", null]);
  });
});
