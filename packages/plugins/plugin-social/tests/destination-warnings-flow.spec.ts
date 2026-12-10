/** T4 acceptance at the call sites: the launch-post case, auto-approval, and the review issue (PAR-17962). */
import { describe, expect, it } from "vitest";
import { tryAutoApprove } from "../src/approval-flow.js";
import { postReviewDescription, routePostReview } from "../src/review.js";
import { validatePostRow } from "../src/validate.js";
import { AUTO_APPROVE_STREAK } from "../src/autonomy.js";
import { approvalWorld, postRow, type World } from "./world.js";

const OWNER = { companyId: "co", userId: "owner-1", isAgent: false } as const;
const LAUNCH = [
  { id: "fb", platform: "facebook", display_name: "PIB", meta: {} },
  { id: "ig", platform: "instagram", display_name: "Instagram", meta: {} },
  { id: "li", platform: "linkedin", display_name: "LinkedIn page", meta: { kind: "organization" } },
  { id: "x", platform: "x", display_name: "@partnersinbiz", meta: {} },
  { id: "peet", platform: "linkedin", display_name: "Peet", meta: { kind: "person" } },
];

/** `defaults`: the saved set; "throws": the state read fails; null: none saved. */
function launchWorld(defaults: string[] | "throws" | null, accounts = LAUNCH) {
  const w = approvalWorld({
    client: null,
    policy: { require_owner: true },
    accounts: accounts.map((a) => ({ ...a, client_kind: null, client_ref: null, client_name: null })),
    destinations: accounts.map((a, i) => ({ id: `d${i}`, company_id: "co", post_id: "p1", account_id: a.id, status: "pending", attempts: 0 })),
  });
  const ctx = w.ctx as unknown as { state: { get: (key: { namespace?: string; stateKey: string }) => Promise<unknown> } };
  const base = ctx.state.get;
  ctx.state.get = async (key) => {
    if (key.namespace === "social-default-destinations") {
      if (defaults === "throws") throw new Error("state down");
      return defaults ? { accountIds: defaults, setBy: "u", setAt: "x" } : null;
    }
    return base(key);
  };
  return w;
}
/** Five team approvals in a row for an original text post, so the ladder is open. */
function openLadder(w: World) {
  for (let i = 0; i < AUTO_APPROVE_STREAK; i++) w.outcomes.push({ post_type: "original:text", stage: "owner", outcome: "approved", round: 1, post_id: `old${i}`, created_at: new Date(Date.now() - i * 60_000).toISOString(), via: "tool" });
}
const row = (w: World) => ({ ...postRow(w), source: "agent" });

describe("launch-post case through validatePostRow", () => {
  it("own default set saved: ok unchanged, two warnings for the LinkedIn person account (outside the set, personal)", async () => {
    const w = launchWorld(["fb", "ig", "li", "x"]);
    const clean = launchWorld(["fb", "ig", "li", "x", "peet"], LAUNCH.slice(0, 4));
    const r = await validatePostRow(w.ctx, "co", postRow(w));
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings.join(" ")).toContain("personal account");
    expect(r.warnings.join(" ")).toContain("outside this scope's default accounts");
    expect(r.ok).toBe((await validatePostRow(clean.ctx, "co", postRow(clean))).ok);
    expect(r.problems.some((p) => /default|personal/i.test(p))).toBe(false);
  });
  it("no set saved: the personal warning only", async () => {
    const w = launchWorld(null);
    expect((await validatePostRow(w.ctx, "co", postRow(w))).warnings).toHaveLength(1);
  });
});

describe("a warned post is not auto-approved", () => {
  const cleanAccounts = LAUNCH.slice(0, 1);
  it("a clean post with an open ladder still auto-approves", async () => {
    const w = launchWorld(["fb"], cleanAccounts);
    openLadder(w);
    expect(await tryAutoApprove(w.ctx, OWNER, row(w))).not.toBeNull();
  });
  it("an account outside the default set: null", async () => {
    const w = launchWorld(["ig"], cleanAccounts);
    openLadder(w);
    expect(await tryAutoApprove(w.ctx, OWNER, row(w))).toBeNull();
  });
  it("a personal account (meta.kind=person): null", async () => {
    const w = launchWorld(null, [LAUNCH[4]!]);
    openLadder(w);
    expect(await tryAutoApprove(w.ctx, OWNER, row(w))).toBeNull();
  });
  it("the default set cannot be read: null", async () => {
    const w = launchWorld("throws", cleanAccounts);
    openLadder(w);
    expect(await tryAutoApprove(w.ctx, OWNER, row(w))).toBeNull();
  });
});

describe("warnings in the review issue", () => {
  const base = { post: { id: "p1", body: "Hi", first_comment: null, client_kind: null, client_ref: null, client_name: null, media: [] }, destinations: ["LinkedIn (Peet)"], pagePath: null as string | null, handTo: { userId: "u", label: "user `u`" } };
  it("postReviewDescription lists the warnings, and has no block without them", () => {
    expect(postReviewDescription({ ...base, warnings: ["LinkedIn (Peet) is a personal account on an organisation post."] })).toContain("- LinkedIn (Peet) is a personal account on an organisation post.");
    expect(postReviewDescription({ ...base, warnings: [] })).not.toContain("Warnings");
    expect(postReviewDescription({ ...base })).not.toContain("Warnings");
  });
  it("routePostReview passes validate-post's warnings into the issue it creates", async () => {
    const w2 = approvalWorld({ ...({} as object), client: null, reviewer: "rev-1", policy: { require_reviewer: true }, accounts: [{ ...LAUNCH[4]!, client_kind: null, client_ref: null, client_name: null }], destinations: [{ id: "d0", company_id: "co", post_id: "p1", account_id: "peet", status: "pending", attempts: 0 }] });
    await routePostReview(w2.ctx, OWNER, postRow(w2));
    expect(w2.created).toHaveLength(1);
    expect(String(w2.created[0]!.description)).toContain("personal account");
  });
});
