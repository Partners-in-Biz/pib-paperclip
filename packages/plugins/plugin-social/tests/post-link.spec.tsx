// @vitest-environment jsdom
/** `?post=<id>` on the Social page (PAR-9994): the real `SocialPage` behind the same stubbed host bridge as limited-picker. */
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
const actions = new Map<string, (params?: Record<string, unknown>) => Promise<unknown>>();
const usePluginAction = (key: string) => {
  if (!actions.has(key)) {
    actions.set(key, async (params) => {
      if (key === "access.me") return { mode: "enforce", open: true, permissions: ["social.posts:view"] };
      if (key === "social.load") return load(params);
      if (key === "social.get-post") throw new Error("Post is not visible");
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

describe("Social: a link to one post (PAR-9994)", () => {
  it("opens the post and drops the param", async () => {
    await open("?client=company%3Aacme&tab=posts&post=acme-post");
    expect(host.navigations).toEqual([{ to: "/social?tab=posts&client=company%3Aacme", replace: true }]);
    expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
    expect(JSON.stringify(toasts)).not.toContain("Post not found");
  });

  it("says a post that is gone was not found", async () => {
    await open("?client=company%3Aacme&tab=posts&post=gone");
    expect(host.navigations).toEqual([{ to: "/social?tab=posts&client=company%3Aacme", replace: true }]);
    expect(document.body.querySelector("[role='dialog']")).toBeNull();
    expect(JSON.stringify(toasts)).toContain("Post not found");
  });
});

describe("My Social: the draft link from personal-draft (PAR-9994)", () => {
  it("opens the post and stays on My Social", async () => {
    host.limited = false;
    host.location = { pathname: "/mysocial", search: "?post=acme-post", hash: "" };
    toasts.length = 0;
    act(() => root.render(createElement(MySocialPage, { context })));
    await settle();
    expect(host.navigations).toEqual([{ to: "/mysocial?tab=posts", replace: true }]);
    expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
    expect(JSON.stringify(toasts)).not.toContain("Post not found");
  });
});
