// @vitest-environment jsdom
/** The hand-post parts of the Social page (PAR-22482): the real `SocialPage` behind the same stubbed host bridge as post-link. */
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/limited-load.json" with { type: "json" };

const COMPANY = "11111111-1111-4111-8111-111111111111";
const CLIENTS = [
  { client: "company:acme", name: "Acme Ltd" },
  { client: "company:beta", name: "Beta Bakery" },
  { client: "contact:jo", name: "Jo Acme" },
];

/** The host: location (a store, so a navigate re-renders), navigations, action calls, and the load answer. */
const host = {
  location: { pathname: "/social", search: "", hash: "" },
  listeners: new Set<() => void>(),
  navigations: [] as Array<{ to: string; replace: boolean }>,
  loads: [] as Array<string | null>,
  limited: true,
};
function navigate(to: string, options?: { replace?: boolean }) {
  host.navigations.push({ to, replace: options?.replace === true });
  const url = new URL(to, "http://host");
  host.location = { pathname: url.pathname, search: url.search, hash: "" };
  host.listeners.forEach((listener) => listener());
}
function load(params: Record<string, unknown> = {}) {
  const asked = typeof params.client === "string" ? params.client : null;
  host.loads.push(asked);
  if (!host.limited) return { ...structuredClone(fixture), scope: asked, client: asked ? fixture.client : null, space: params.space ?? "company" };
  const client = asked ?? CLIENTS[0]!.client;
  const [kind, id] = client.split(":");
  const name = CLIENTS.find((c) => c.client === client)!.name;
  // Social sends the keys in `limitedTo` and the names in `clients`.
  return { ...structuredClone(fixture), scope: client, client: { ...fixture.client, kind, id, name, client }, clients: CLIENTS, limitedTo: { client, clients: CLIENTS.map((c) => c.client) } };
}
const toasts: unknown[] = [];
const calls: Array<{ key: string; params: Record<string, unknown> }> = [];
let listed: unknown[] = [];
let skippedPosts: unknown[] = [];
let readError: string | null = null;
const li = fixture.accounts[0]!;
const fb = { ...li, id: "fb-account", platform: "facebook", displayName: "Acme Facebook Page" };
const copy = (id: string, account: typeof li, status: string, extra: Record<string, unknown> = {}) => ({
  id, accountId: account.id, platform: account.platform, accountName: account.displayName, status, manual: true, externalUrl: null, error: null,
  publishedAt: null, attempts: 0, issueId: null, handPost: status === "published" ? null : { text: "Body", title: null, firstComment: null, url: "https://linkedin.com", prefilled: false, mediaByHand: false }, ...extra,
});
const skippedCopy = (id = "d-li") => copy(id, li, "skipped", { skipped: { at: "2026-12-11T07:00:00.000Z", by: { kind: "person", id: "user-member" }, reason: "Campaign is over" } });
const post = (id: string, status: string, destinations: unknown[]) => ({ ...fixture.posts[0]!, id, body: `Body of ${id}`, status, destinations });
const actions = new Map<string, (params?: Record<string, unknown>) => Promise<unknown>>();
const usePluginAction = (key: string) => {
  if (!actions.has(key)) {
    actions.set(key, async (params) => {
      if (key === "access.me") return { mode: "enforce", open: true, permissions: ["social.posts:view"] };
      calls.push({ key, params: params ?? {} });
      if (key === "social.load") return { ...load(params), posts: listed, accounts: [li, fb] };
      if (readError && (key === "social.skipped-posts" || key === "social.get-post")) throw new Error(readError);
      if (key === "social.skipped-posts") return skippedPosts;
      if (key === "social.get-post") {
        const found = [...listed, ...skippedPosts].find((p) => (p as { id: string }).id === params?.postId);
        if (!found) throw new Error("Post is not visible");
        return found;
      }
      if (key === "social.skip-destination" || key === "social.update-post" || key === "social.back-to-draft") return {};
      return new Promise(() => {});
    });
  }
  return actions.get(key)!;
};
const hooks: Record<string, unknown> = {
  usePluginAction,
  useHostLocation: () => useSyncExternalStore((listener) => (host.listeners.add(listener), () => host.listeners.delete(listener)), () => host.location),
  useHostNavigation: () => ({ navigate, resolveHref: (to: string) => to, linkProps: (to: string) => ({ href: to }) }),
  useHostContext: () => ({ companyId: COMPANY, companyPrefix: "PAR", userId: "user-member", entityId: null, entityType: null, projectId: null }),
  usePluginToast: () => (toast: unknown) => void toasts.push(toast),
  useHostNewIssue: () => () => {},
};
(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy(hooks, { get: (target, key: string) => (key in target ? target[key] : () => null) }),
};
globalThis.fetch = (async () => new Response("[]", { status: 404 })) as typeof fetch;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { SocialPage, MySocialPage } = await import("../src/ui/index.js");

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host.location = { pathname: "/social", search: "", hash: "" };
  host.navigations.length = 0;
  host.loads.length = 0;
  host.limited = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  for (let round = 0; round < 4; round++) {
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }
}
const context = { companyId: COMPANY, companyPrefix: "PAR", userId: "user-member", entityId: null, entityType: null, projectId: null };

async function open(search: string) {
  host.limited = false;
  host.location = { pathname: "/social", search, hash: "" };
  toasts.length = 0;
  act(() => root.render(createElement(SocialPage, { context })));
  await settle();
}

const dialog = () => document.body.querySelector<HTMLElement>("[role='dialog']")!;
const text = () => document.body.textContent ?? "";
const button = (label: string, within: ParentNode = document.body) => [...within.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(label))!;
async function click(el: HTMLElement) {
  expect(el).toBeDefined();
  act(() => el.click());
  await settle();
}
const sent = (key: string) => calls.filter((c) => c.key === key);
beforeEach(() => {
  calls.length = 0;
  listed = [];
  skippedPosts = [];
  readError = null;
});

describe("the Posts list and the post page (PAR-22393)", () => {
  it("say Waiting for hand post, not publishing", async () => {
    listed = [post("two", "publishing", [copy("a", li, "awaiting_manual"), copy("b", fb as typeof li, "awaiting_manual")])];
    await open("?client=company%3Aacme&tab=posts");
    expect(text()).toContain("Waiting for hand post: LinkedIn, Facebook");
    expect(text()).not.toContain("publishing");
    await open("?client=company%3Aacme&tab=posts&post=two");
    expect(dialog().textContent).toContain("Waiting for hand post: LinkedIn, Facebook");
  });

  it("keeps publishing for a post in flight with no waiting copy", async () => {
    listed = [post("flight", "publishing", [copy("a", li, "publishing")])];
    await open("?client=company%3Aacme&tab=posts&post=flight");
    expect(dialog().textContent).toContain("publishing");
    expect(dialog().textContent).not.toContain("Waiting for hand post");
  });
});

describe("skip (PAR-22482)", () => {
  it("cannot be sent without a reason", async () => {
    listed = [post("wait", "publishing", [copy("a", li, "awaiting_manual")])];
    await open("?client=company%3Aacme&tab=posts&post=wait");
    await click(button("Skip", dialog()));
    const field = dialog().querySelector<HTMLInputElement>("input[aria-label='Why is LinkedIn skipped?']")!;
    expect(button("Skip LinkedIn", dialog()).disabled).toBe(true);
    act(() => field.form!.requestSubmit());
    expect(sent("social.skip-destination")).toEqual([]);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "  Campaign is over ");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Skip LinkedIn", dialog()));
    expect(sent("social.skip-destination").map((c) => c.params)).toEqual([{ postId: "wait", destinationId: "a", reason: "Campaign is over" }]);
  });

  it("the Skipped filter opens an archived post the page does not hold, with who, when, why and Mark as posted", async () => {
    skippedPosts = [post("gone-quiet", "approved", [skippedCopy()])];
    await open("?client=company%3Aacme&tab=posts");
    expect(text()).not.toContain("Body of gone-quiet");
    await click(button("Skipped"));
    expect(sent("social.skipped-posts")[0]!.params).toMatchObject({ client: "company:acme" });
    await click([...document.body.querySelectorAll<HTMLElement>("*")].find((el) => el.textContent === "Body of gone-quiet" && !el.children.length)!);
    expect(dialog().textContent).toMatch(/Skipped by you on .*11.*: Campaign is over/);
    expect(button("Mark as posted", dialog())).toBeDefined();
  });

  it("says automatically for a copy that expired on its own (PAR-23097)", async () => {
    const expired = copy("d-li", li, "skipped", { skipped: { at: "2026-12-11T07:00:00.000Z", by: { kind: "auto", id: null }, reason: "Nobody posted it" } });
    listed = [post("expired", "approved", [expired])];
    await open("?client=company%3Aacme&tab=posts&post=expired");
    expect(dialog().textContent).toMatch(/Skipped automatically on .*11.*: Nobody posted it/);
    expect(dialog().textContent).not.toContain("a team member");
  });

  it("the composer saves without the skipped account", async () => {
    listed = [post("mixed", "failed", [copy("f", fb as typeof li, "failed"), skippedCopy()])];
    await open("?client=company%3Aacme&tab=posts&post=mixed");
    await click(button("Edit", dialog()));
    const skippedPick = [...document.body.querySelectorAll<HTMLButtonElement>("button[title='Skipped for this post']")].at(-1)!;
    expect(skippedPick.disabled).toBe(true);
    expect(skippedPick.getAttribute("aria-pressed")).not.toBe("true");
    await click(button("Save draft"));
    const [save] = sent("social.update-post");
    expect(JSON.stringify(save!.params)).toContain("fb-account");
    expect(JSON.stringify(save!.params)).not.toContain(li.id);
    expect(sent("social.detach").map((c) => c.params.accountId)).not.toContain(li.id);
  });
});

describe("a read that fails is not an empty answer (PAR-22482)", () => {
  it("the Skipped filter says it could not load, and Try again reads it again", async () => {
    skippedPosts = [post("gone-quiet", "approved", [skippedCopy()])];
    readError = "Worker timed out";
    await open("?client=company%3Aacme&tab=posts");
    await click(button("Skipped"));
    expect(text()).toContain("Skipped posts could not load");
    expect(text()).toContain("Worker timed out");
    expect(text()).not.toContain("No posts here");
    readError = null;
    await click(button("Try again"));
    expect(text()).toContain("Body of gone-quiet");
    expect(text()).not.toContain("could not load");
  });

  it("a post link says could not load on a failure, and not found only when the post is gone", async () => {
    readError = "Worker timed out";
    await open("?client=company%3Aacme&tab=posts&post=unlisted");
    expect(JSON.stringify(toasts)).toContain("The post could not load");
    expect(JSON.stringify(toasts)).not.toContain("Post not found");
    readError = null;
    await open("?client=company%3Aacme&tab=posts&post=gone");
    expect(JSON.stringify(toasts)).toContain("Post not found");
  });
});
