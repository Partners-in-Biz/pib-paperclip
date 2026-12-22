/**
 * PAR-22506: TikTok's Content Sharing Guidelines (Direct Post, rule 5c). A post to a connected TikTok account is approved only by
 * a person's click that carries the consent line shown beside the button. Every other route that can finish an approval stops
 * short of it; a manual TikTok account works as before.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { approvePostByDelegate, completeApproval, signoffState } from "../src/approval-flow.js";
import { clearApprovalHealthCache, deliverClientAnswers, requestClientApproval } from "../src/client-approval.js";
import { loadSocialConfig } from "../src/config.js";
import { postFingerprint } from "../src/content-hash.js";
import { tiktokConsentText } from "../src/oauth/providers/tiktok-post.js";
import { delegateForPost } from "../src/review.js";
import { publishPost } from "../src/publish.js";
import { approvalStatusRecord, attachDestination, recordReviewVerdictRecord, runReviewsNowRecord, setApprovalPolicyRecord, transitionPost, unschedulePostRecord } from "../src/service.js";
import { hasConnectedTikTok, NEEDS_PERSON } from "../src/tiktok-consent.js";
import { delegateWorld, RHEA } from "./delegate-world.js";
import { account, approvalWorld, PERSON, postRow, REVIEWER_AGENT, SOCIAL_AGENT, type WorldOptions } from "./world.js";

const MUSIC = "By posting, you agree to TikTok's Music Usage Confirmation.";
const BRANDED = "By posting, you agree to TikTok's Branded Content Policy and Music Usage Confirmation.";
const CLIENT = { client_kind: "company" as const, client_ref: "c1", client_name: "Acme" };
const CONNECTED = { id: "a1", platform: "tiktok" as const, ...CLIENT };
const MANUAL = { ...CONNECTED, external_id: "manual:acme", manual: true };

const tiktokWorld = (opts: WorldOptions = {}, acct: WorldOptions["accounts"] = [CONNECTED]) => {
  const w = approvalWorld({ accounts: acct, ...opts });
  w.post.overrides = { tiktok: { privacy: "PUBLIC_TO_EVERYONE" } };
  w.post.media = [{ url: "https://m.test/a.mp4", kind: "video", mime: "video/mp4", altText: null }];
  return w;
};
const ownerRows = (w: { outcomes: Array<Record<string, unknown>> }) => w.outcomes.filter((o) => o.stage === "owner");

beforeEach(() => clearApprovalHealthCache());

describe("a person's click", () => {
  it("the consent text is TikTok's wording, with the Branded Content Policy only for branded content", () => {
    expect(tiktokConsentText(undefined)).toBe(MUSIC);
    expect(tiktokConsentText({ brandContent: "false" })).toBe(MUSIC);
    expect(tiktokConsentText({ brandContent: "true" })).toBe(BRANDED);
  });

  it("with the consent it approves, and the ledger keeps the text and who agreed", async () => {
    const w = tiktokWorld();
    await transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC);
    expect(w.post.status).toBe("approved");
    expect(ownerRows(w)).toMatchObject([{ outcome: "approved", via: "ui", actor_user_id: "owner-1", note: `TikTok consent: ${MUSIC}` }]);
  });

  it("without the consent (an old page, a raw call) it is refused and nothing is recorded", async () => {
    const w = tiktokWorld();
    await expect(transitionPost(w.ctx, PERSON, "p1", "approved")).rejects.toThrow(/consent line/);
    expect(w.post.status).toBe("review");
    expect(w.outcomes).toEqual([]);
  });

  it("consent to the other text is refused: branded content was switched on after the page loaded", async () => {
    const w = tiktokWorld();
    w.post.overrides = { tiktok: { privacy: "PUBLIC_TO_EVERYONE", brandContent: "true" } };
    await expect(transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC)).rejects.toThrow(/choices of this post changed/);
    expect(w.post.status).toBe("review");
    await transitionPost(w.ctx, PERSON, "p1", "approved", BRANDED);
    expect(w.post.status).toBe("approved");
  });

  it("a skipped TikTok copy asks for no consent", async () => {
    const ctx = (status: string) => ({
      db: { namespace: "plugin_social", query: async (sql: string) => (/FROM \S*destinations/.test(sql) ? [{ id: "d1", post_id: "p1", account_id: "a1", status }] : [{ ...CONNECTED, external_id: "tt-1" }]) },
    }) as never;
    expect(await hasConnectedTikTok(ctx("pending"), "co", { id: "p1" })).toBe(true);
    expect(await hasConnectedTikTok(ctx("skipped"), "co", { id: "p1" })).toBe(false);
  });

  it("an agent cannot give it, even with the text", async () => {
    const w = tiktokWorld();
    await expect(transitionPost(w.ctx, SOCIAL_AGENT, "p1", "approved", MUSIC)).rejects.toThrow();
    expect(w.post.status).toBe("review");
  });

  it("a personal draft needs it too", async () => {
    const w = tiktokWorld({ client: null }, [{ id: "a1", platform: "tiktok", scope: "personal", owner_user_id: "owner-1" }]);
    Object.assign(w.post, { scope: "personal", status: "draft" });
    await expect(transitionPost(w.ctx, PERSON, "p1", "approved")).rejects.toThrow(/consent line/);
    expect(w.post.status).toBe("draft");
    await transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC);
    expect(w.post.status).toBe("approved");
    expect(ownerRows(w)).toMatchObject([{ note: `TikTok consent: ${MUSIC}` }]);
  });

  it("a manual TikTok account needs no consent text", async () => {
    const w = tiktokWorld({}, [MANUAL]);
    await transitionPost(w.ctx, PERSON, "p1", "approved");
    expect(w.post.status).toBe("approved");
  });
});

describe("the delegated approver", () => {
  const withAccount = (extra: Record<string, unknown>) => {
    const w = delegateWorld();
    const row = account("a1", { platform: "tiktok", ...extra });
    const db = w.ctx.db as unknown as { query: (sql: string, params: unknown[]) => Promise<unknown[]> };
    const base = db.query;
    db.query = async (sql, params) => (/FROM \S+\.accounts WHERE/.test(sql) ? [row] : base(sql, params));
    w.pass();
    return w;
  };

  it("is refused on a connected account: a person must approve", async () => {
    const w = withAccount({});
    await expect(approvePostByDelegate(w.ctx, RHEA, postRow(w))).rejects.toThrow(NEEDS_PERSON);
    expect(NEEDS_PERSON).toMatch(/a person must approve it/);
    expect(w.post.status).toBe("review");
    expect(w.ownerRows()).toEqual([]);
  });

  it("is allowed on a manual one", async () => {
    const w = withAccount({ external_id: "manual:velox", manual: true });
    await approvePostByDelegate(w.ctx, RHEA, postRow(w));
    expect(w.post.status).toBe("approved");
  });
});

describe.each([
  ["connected", CONNECTED, "review"],
  ["manual", MANUAL, "approved"],
] as const)("routes that finish an approval without the owner's click, %s TikTok account", (_name, acct, expected) => {
  it(`the Reviewer's pass leaves the post ${expected}`, async () => {
    const w = tiktokWorld({ reviewer: "rev-1", reviewIssue: "iss-9", policy: { require_reviewer: true, require_owner: false } }, [acct]);
    await recordReviewVerdictRecord(w.ctx, REVIEWER_AGENT, { postId: "p1", verdict: "pass" });
    expect(w.post.status).toBe(expected);
  });

  it(`the client's approval link leaves the post ${expected}`, async () => {
    const w = tiktokWorld({ reviewIssue: "iss-9", policy: { require_owner: false, require_client: true } }, [acct]);
    const made = await requestClientApproval(w.ctx, "co", postRow(w), await loadSocialConfig(w.ctx, "co"), { createdBy: "ag-social", byAgent: true });
    w.answer(made.approvalId, "approved", "Sam Jones", null);
    expect(await deliverClientAnswers(w.ctx, "co", "UTC")).toMatchObject({ delivered: 1, failed: 0 });
    expect(w.outcomes).toMatchObject([{ stage: "client", outcome: "approved" }]);
    expect(w.post.status).toBe(expected);
  });

  it(`a client approval a person recorded leaves the post ${expected}`, async () => {
    const w = tiktokWorld({ policy: { require_owner: false, require_client: true } }, [acct]);
    const { recordClientApprovalByPerson } = await import("../src/approval-flow.js");
    await recordClientApprovalByPerson(w.ctx, PERSON, postRow(w), "Sam approved it by phone on Monday");
    expect(w.post.status).toBe(expected);
  });

  it(`a loosened policy leaves the post ${expected}`, async () => {
    const w = tiktokWorld({ policy: { require_owner: false, require_client: true } }, [acct]);
    // The owner signed off earlier, without TikTok's consent (a row from before this version).
    const { postFingerprint } = await import("../src/content-hash.js");
    const { hash } = await postFingerprint(w.ctx, postRow(w));
    w.outcomes.push({ id: "o0", post_id: "p1", stage: "owner", outcome: "approved", round: 1, content_hash: hash, via: "ui", actor_user_id: "owner-1", actor_agent_id: null, note: null, created_at: new Date().toISOString() });
    await setApprovalPolicyRecord(w.ctx, PERSON, { client: "company:c1", requireClient: false, requireOwner: true });
    expect(w.post.status).toBe(expected);
  });
});

describe("each guard on its own", () => {
  const legacyClick = async (w: ReturnType<typeof tiktokWorld>) => {
    const { hash } = await postFingerprint(w.ctx, postRow(w));
    w.outcomes.push({ id: "o0", post_id: "p1", stage: "owner", outcome: "approved", round: 1, content_hash: hash, via: "ui", actor_user_id: "owner-1", actor_agent_id: null, note: null, created_at: new Date().toISOString() });
  };

  it("completeApproval itself refuses without a recorded consent, whoever calls it", async () => {
    const w = tiktokWorld();
    await expect(completeApproval(w.ctx, PERSON, postRow(w), "Anyone")).rejects.toThrow(NEEDS_PERSON);
    await legacyClick(w);
    await expect(completeApproval(w.ctx, PERSON, postRow(w), "Anyone")).rejects.toThrow(NEEDS_PERSON);
    expect(w.post.status).toBe("review");
  });

  it("a click from before this version, without the consent, counts as missing, so the post asks for it again", async () => {
    const w = tiktokWorld();
    await legacyClick(w);
    expect(await signoffState(w.ctx, "co", postRow(w))).toMatchObject({ signoffs: { owner: "none" }, missing: ["owner"] });
    const manual = tiktokWorld({}, [MANUAL]);
    await legacyClick(manual);
    expect((await signoffState(manual.ctx, "co", postRow(manual))).missing).toEqual([]);
  });

  it("a consent that cannot be recorded is not an approval", async () => {
    const w = tiktokWorld();
    const db = w.ctx.db as unknown as { execute: (sql: string, params: unknown[]) => Promise<unknown> };
    const base = db.execute;
    db.execute = async (sql, params) => { if (/INSERT INTO \S+review_outcomes/.test(sql)) throw new Error("db down"); return base(sql, params); };
    await expect(transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC)).rejects.toThrow(/could not be recorded/);
    expect(w.post.status).toBe("review");
  });

  it("where only the client approves, the team still sees that a person is needed, and the click after the client completes it", async () => {
    const w = tiktokWorld({ policy: { require_owner: false, require_client: true } });
    expect((await approvalStatusRecord(w.ctx, PERSON, "p1")).policy.requireOwner).toBe(true);
    const { recordClientApprovalByPerson } = await import("../src/approval-flow.js");
    await recordClientApprovalByPerson(w.ctx, PERSON, postRow(w), "Sam approved it by phone on Monday");
    expect(w.post.status).toBe("review");
    await transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC);
    expect(w.post.status).toBe("approved");
  });

  it("the review issue is never handed to a delegate that would be refused", async () => {
    const POLICY = { requireOwner: true, requireClient: false };
    const w = delegateWorld();
    expect(await delegateForPost(w.ctx, "co", postRow(w), POLICY)).not.toBeNull();
    const row = account("a1", { platform: "tiktok" });
    const db = w.ctx.db as unknown as { query: (sql: string, params: unknown[]) => Promise<unknown[]> };
    const base = db.query;
    db.query = async (sql, params) => (/FROM \S+\.accounts WHERE/.test(sql) ? [row] : base(sql, params));
    expect(await delegateForPost(w.ctx, "co", postRow(w), POLICY)).toBeNull();
  });
});

describe("after the click", () => {
  it("the client's later approval completes a post the owner already consented to", async () => {
    const w = tiktokWorld({ policy: { require_client: true } });
    await transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC);
    expect(w.post.status).toBe("review");
    const { recordClientApprovalByPerson } = await import("../src/approval-flow.js");
    await recordClientApprovalByPerson(w.ctx, PERSON, postRow(w), "Sam approved it by phone on Monday");
    expect(w.post.status).toBe("approved");
  });

  it("a connected TikTok account cannot join an approved post; a manual one can", async () => {
    const accounts = [{ id: "a1", ...CLIENT }, { ...CONNECTED, id: "a2" }, { ...MANUAL, id: "a3" }];
    const w = tiktokWorld({}, accounts);
    w.post.status = "approved";
    await expect(attachDestination(w.ctx, PERSON, { postId: "p1", accountId: "a2" })).rejects.toThrow(/cannot take a connected TikTok account/);
    await expect(attachDestination(w.ctx, PERSON, { postId: "p1", accountId: "a3" })).resolves.toBeTruthy();
  });
});

describe("back to draft withdraws the consent, whoever pulls the post back", () => {
  type TikTokWorld = ReturnType<typeof tiktokWorld>;
  const routes: Array<[string, (w: TikTokWorld) => Promise<unknown>]> = [
    ["Back to draft on an approved post", (w) => transitionPost(w.ctx, PERSON, "p1", "draft")],
    ["Back to draft on a failed post", (w) => { w.post.status = "failed"; return transitionPost(w.ctx, PERSON, "p1", "draft"); }],
    ["unschedule-post by an agent", (w) => { w.post.status = "scheduled"; return unschedulePostRecord(w.ctx, SOCIAL_AGENT, { postId: "p1", reason: "Wrong day" }); }],
    ["the publish job holding it back", async (w) => {
      w.post.status = "scheduled";
      const policy = w.policy()!;
      const before = policy.require_reviewer;
      const kept = w.outcomes.splice(0, w.outcomes.length, ...w.outcomes.filter((o) => o.stage !== "reviewer"));
      policy.require_reviewer = true;
      await publishPost(w.ctx, await loadSocialConfig(w.ctx, "co"), "p1");
      policy.require_reviewer = before;
      w.outcomes.splice(0, w.outcomes.length, ...kept);
    }],
  ];

  describe.each(routes)("%s", (_name, pullBack) => {
    it.each([["connected", CONNECTED, "review"], ["manual", MANUAL, "approved"]] as const)("a new Reviewer pass: %s account ends %s", async (_kind, acct, expected) => {
      const w = tiktokWorld({ reviewer: "rev-1", reviewIssue: "iss-9", policy: { require_reviewer: true, require_owner: false } }, [acct]);
      await recordReviewVerdictRecord(w.ctx, REVIEWER_AGENT, { postId: "p1", verdict: "pass" });
      if (acct === CONNECTED) await transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC);
      expect(w.post.status).toBe("approved");
      await pullBack(w);
      expect(w.post.status).toBe("draft");
      await transitionPost(w.ctx, SOCIAL_AGENT, "p1", "review");
      if (w.post.status === "review") await recordReviewVerdictRecord(w.ctx, REVIEWER_AGENT, { postId: "p1", verdict: "pass" });
      expect(w.post.status).toBe(expected);
    });

    it("Run reviews now leaves it in review, and a new click approves it", async () => {
      const w = tiktokWorld({ policy: {} });
      await transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC);
      await pullBack(w);
      expect(w.post.status).toBe("draft");
      await transitionPost(w.ctx, SOCIAL_AGENT, "p1", "review");
      expect(await runReviewsNowRecord(w.ctx, PERSON, { client: "company:c1" })).toMatchObject({ total: 1, approved: 0 });
      expect(w.post.status).toBe("review");
      expect((await signoffState(w.ctx, "co", postRow(w))).missing).toEqual(["owner"]);
      await transitionPost(w.ctx, PERSON, "p1", "approved", MUSIC);
      expect(w.post.status).toBe("approved");
    });
  });
});
