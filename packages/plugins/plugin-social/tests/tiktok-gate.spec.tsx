// @vitest-environment jsdom
/**
 * PAR-22506: TikTok's audit rules on the real `Composer` and `PostDetail`, behind a stubbed host bridge. The button that sends
 * or approves stays disabled until every connected TikTok account answered the creator query and the choices are complete.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/limited-load.json" with { type: "json" };
import type { Account, Destination, Post, Snapshot } from "../src/ui/types.js";

(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy({} as Record<string, unknown>, {
    get: (_t, key: string) => ({
      usePluginAction: () => () => new Promise(() => {}),
      useHostLocation: () => ({ pathname: "/social", search: "", hash: "" }),
      useHostNavigation: () => ({ navigate: () => {}, resolveHref: (to: string) => to, linkProps: (to: string) => ({ href: to }) }),
      useHostContext: () => ({ companyId: "co", companyPrefix: "PAR", userId: "user-1", entityId: null, entityType: null, projectId: null }),
    })[key] ?? (() => null),
  }),
};
globalThis.fetch = (async () => new Response("[]", { status: 404 })) as typeof fetch;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { Composer } = await import("../src/ui/composer.js");
const { PostDetail } = await import("../src/ui/posts.js");

const LIMIT = "TikTok is not accepting more posts from this account right now. Try again later.";
const DISCLOSE = "You need to indicate if your content promotes yourself, a third party, or both.";
const base = fixture as unknown as Snapshot;
const acct = (id: string, platform: string, extra: Partial<Account> = {}) => ({ ...base.accounts[0]!, id, platform, displayName: `${platform} ${id}`, handle: id, externalId: id, connected: true, manual: false, status: "connected", ...extra }) as Account;
const ACCOUNTS = [acct("li", "linkedin"), acct("tt", "tiktok"), acct("tt2", "tiktok"), acct("ttm", "tiktok", { manual: true, externalId: "manual:velox" })];
const snapshot = (extra: Partial<Snapshot> = {}) => ({ ...structuredClone(base), canPost: true, accounts: ACCOUNTS, viewer: { ...base.viewer, userId: "user-1" }, approvalPolicy: undefined, ...extra }) as Snapshot;
const post = (ids: string[], extra: Partial<Post> = {}): Post => ({
  id: "p1", client: null, clientKind: null, clientRef: null, clientName: null, body: "Spring sale", status: "review", scope: "org", ownerUserId: "user-1", scheduledAt: null, publishedAt: null,
  firstComment: null, replyTo: null, quote: null, note: null, media: [], overrides: { tiktok: { privacy: "PUBLIC_TO_EVERYONE", allowComment: "true" } }, source: "ui", experimentId: null, experimentArm: null,
  scheduleIssueId: null, error: null, failureIssueId: null, createdAt: null, updatedAt: null,
  destinations: ids.map((id) => { const a = ACCOUNTS.find((x) => x.id === id)!; return { id: `d-${id}`, accountId: id, platform: a.platform, accountName: a.displayName, accountStatus: "connected", status: "pending", manual: a.manual, attempts: 0, nextAttemptAt: null, externalId: null, externalUrl: null, lastError: null, publishedAt: null, issueId: null } as Destination; }),
  ...extra,
});
const creator = (accountId: string) => ({ accountId, nickname: `Nick ${accountId}`, username: accountId, avatarUrl: null, privacyOptions: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"], commentDisabled: false, duetDisabled: false, stitchDisabled: false, maxVideoDurationSec: 600 });

let answers: Record<string, () => Promise<unknown>>;
let calls: Array<{ key: string; params: Record<string, unknown> }>;
const run = ((key: string, params: Record<string, unknown> = {}) => {
  calls.push({ key, params });
  if (key === "social.tiktok-creator") return (answers[String(params.accountId)] ?? (() => Promise.resolve(creator(String(params.accountId)))))();
  if (key === "social.approve") return Promise.resolve({ approval: { scheduled: false, scheduledAt: null, message: "Approved." } });
  return new Promise(() => {});
}) as never;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  answers = {};
  calls = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
async function compose(p: Post) {
  act(() => root.render(createElement(Composer, { snapshot: snapshot(), post: p, run, onClose: () => {} })));
  await settle();
  return button("Save & send for review");
}
async function open(p: Post, snap = snapshot()) {
  act(() => root.render(createElement(PostDetail, { post: p, snapshot: snap, run, onClose: () => {}, onEdit: () => {} })));
  await settle();
}
const panel = () => document.querySelector<HTMLElement>("[data-testid='tiktok-approval']");

describe("composer: Save & send for review", () => {
  it("is enabled once TikTok answered and the choices are complete", async () => {
    expect((await compose(post(["tt"]))).disabled).toBe(false);
  });

  it("stays disabled while the creator query is loading", async () => {
    answers.tt = () => new Promise(() => {});
    expect((await compose(post(["tt"]))).disabled).toBe(true);
  });

  it("stays disabled when the creator query failed, though a privacy value is saved", async () => {
    answers.tt = () => Promise.reject(new Error("TikTok did not answer the creator query: 500"));
    expect((await compose(post(["tt"]))).disabled).toBe(true);
  });

  it("at the posting limit it says to try again later", async () => {
    answers.tt = () => Promise.reject(new Error("TikTok did not answer the creator query: spam_risk_too_many_posts: daily cap"));
    const save = await compose(post(["tt"]));
    expect(save.disabled).toBe(true);
    expect(save.title).toBe(LIMIT);
    expect(document.body.textContent!.split(LIMIT)).toHaveLength(2);
  });

  it("is gated with another platform first, whose tab is the open one", async () => {
    const save = await compose(post(["li", "tt"], { overrides: {} }));
    expect(document.body.textContent).not.toContain("Who can view this video");
    expect(save.disabled).toBe(true);
    expect(save.title).toBe("Choose who can view this video.");
  });

  it("drops the blockers when the TikTok account is deselected", async () => {
    const save = await compose(post(["li", "tt"], { overrides: {} }));
    expect(save.disabled).toBe(true);
    const box = [...document.querySelectorAll<HTMLElement>("label, button")].find((el) => el.textContent?.includes("tiktok tt") && !el.textContent.includes("tt2") && !el.textContent.includes("linkedin"))!;
    act(() => (box.querySelector<HTMLElement>("input") ?? box).click());
    await settle();
    expect(button("Save & send for review").disabled).toBe(false);
  });

  it("asks every connected TikTok account: one failure keeps it shut", async () => {
    answers.tt2 = () => Promise.reject(new Error("down"));
    expect((await compose(post(["tt", "tt2"]))).disabled).toBe(true);
  });

  it("a manual TikTok account is neither asked nor gated", async () => {
    expect((await compose(post(["ttm"], { overrides: {} }))).disabled).toBe(false);
    expect(calls.filter((c) => c.key === "social.tiktok-creator")).toEqual([]);
  });

  it("disclosure on with nothing chosen: the button's hover text is TikTok's sentence", async () => {
    const save = await compose(post(["tt"]));
    const toggle = [...document.querySelectorAll<HTMLElement>("label")].find((l) => /Disclose/i.test(l.textContent ?? ""))!;
    act(() => (toggle.querySelector<HTMLElement>("input, button") ?? toggle).click());
    await settle();
    expect(save.disabled).toBe(true);
    expect(save.title).toBe(DISCLOSE);
  });

  it("branded content: the disabled Only me option says why", async () => {
    await compose(post(["tt"], { overrides: { tiktok: { privacy: "PUBLIC_TO_EVERYONE", brandContent: "true" } } }));
    const option = [...document.querySelectorAll("option")].find((o) => o.value === "SELF_ONLY")!;
    expect(option.disabled).toBe(true);
    expect(`${option.title} ${option.textContent}`).toContain("Branded content visibility cannot be set to private.");
  });
});

describe("the Approve step", () => {
  it("shows who posts, the choices and the consent line, and the click carries that text", async () => {
    await open(post(["li", "tt"]));
    const text = panel()!.textContent!;
    expect(text).toContain("Posting as Nick tt");
    expect(text).toContain("Everyone");
    expect(text).toContain("Comment");
    expect(text).toContain("By posting, you agree to TikTok's Music Usage Confirmation.");
    expect(panel()!.compareDocumentPosition(button("Approve")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button("Approve").disabled).toBe(false);
    act(() => button("Approve").click());
    await settle();
    expect(calls.find((c) => c.key === "social.approve")!.params).toEqual({ postId: "p1", tiktokConsent: "By posting, you agree to TikTok's Music Usage Confirmation." });
  });

  it("branded content adds the policy and the label", async () => {
    await open(post(["tt"], { overrides: { tiktok: { privacy: "PUBLIC_TO_EVERYONE", brandContent: "true" } } }));
    expect(panel()!.textContent).toContain("By posting, you agree to TikTok's Branded Content Policy and Music Usage Confirmation.");
    expect(panel()!.textContent).toContain("Paid partnership");
    expect([...panel()!.querySelectorAll("a")].map((a) => a.href)).toEqual([expect.stringContaining("bc-policy"), expect.stringContaining("music-usage-confirmation")]);
  });

  it.each([["loading", () => new Promise(() => {})], ["failed", () => Promise.reject(new Error("down"))]])("Approve is disabled while the creator query is %s", async (_n, answer) => {
    answers.tt = answer as () => Promise<unknown>;
    await open(post(["tt"]));
    expect(button("Approve").disabled).toBe(true);
  });

  it("My Social: the same panel and gate on a draft", async () => {
    answers.tt = () => Promise.reject(new Error("reached_active_user_cap"));
    await open(post(["tt"], { status: "draft", scope: "personal" }), snapshot({ space: "me" }));
    expect(panel()!.textContent).toContain(LIMIT);
    expect(button("Approve").disabled).toBe(true);
  });

  it("a manual account: no panel, no query, no consent sent", async () => {
    await open(post(["ttm"], { overrides: {} }));
    expect(panel()).toBeNull();
    act(() => button("Approve").click());
    await settle();
    expect(calls.find((c) => c.key === "social.approve")!.params).toEqual({ postId: "p1" });
    expect(calls.some((c) => c.key === "social.tiktok-creator")).toBe(false);
  });
});
