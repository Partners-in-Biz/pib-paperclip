// @vitest-environment jsdom
/** S5-13: the real `CampaignsPage`, behind a stubbed host bridge, sends the owner's assessment to `campaigns.set-li-assessment`. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/limited-load.json" with { type: "json" };
import type { CampaignDetailData } from "../src/ui/detail.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const saved: unknown[] = [];

function detail(canWrite: boolean): CampaignDetailData {
  return {
    campaign: { id: "c1", name: "Cold pilot", description: "", status: "draft", audienceTags: ["expo"], audienceMode: "tags", approvalIssueId: null, approvalStatus: null, steps: [{ position: 1, delayDays: 0, subject: "Hi", body: "Hello" }], stats: { enrolled: 0, running: 0, done: 0 } },
    approval: null, audience: { matching: 3, willGet: 3, leftOut: 0, sample: [] }, enrolled: { total: 0, running: 0, done: 0, stopped: 0, sample: [] },
    next: { at: null, stepPosition: null, contacts: 0, waitingOnAgent: 0, sending: 0 } as never,
    liAssessment: { text: "We sell to UK firms.", canWrite },
  };
}
const actions = new Map<string, (params?: Record<string, unknown>) => Promise<unknown>>();
const usePluginAction = (key: string) => {
  if (!actions.has(key)) {
    actions.set(key, async (params) => {
      if (key === "access.me") return { mode: "off", open: true, permissions: [] };
      if (key === "campaigns.load") return structuredClone(fixture);
      if (key === "campaigns.detail") return detail(true);
      if (key === "campaigns.set-li-assessment") {
        saved.push(params);
        return { approvalReset: false };
      }
      return new Promise(() => {});
    });
  }
  return actions.get(key)!;
};
const location = { pathname: "/campaigns", search: "?campaign=c1", hash: "" };
const hooks: Record<string, unknown> = {
  usePluginAction,
  useHostLocation: () => location,
  useHostNavigation: () => ({ navigate: () => {}, resolveHref: (to: string) => to, linkProps: (to: string) => ({ href: to }) }),
  useHostContext: () => ({ companyId: COMPANY, companyPrefix: "PAR", userId: "user-owner", entityId: null, entityType: null, projectId: null }),
  usePluginToast: () => () => null,
  useHostNewIssue: () => () => {},
};
(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy(hooks, { get: (target, key: string) => (key in target ? target[key] : () => null) }),
};
globalThis.fetch = (async () => new Response("[]", { status: 404 })) as typeof fetch;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CampaignsPage } = await import("../src/ui/index.js");

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { saved.length = 0; container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function settle() {
  for (let round = 0; round < 4; round++) await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
}
const field = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Legitimate-interest assessment (UK)']");
const save = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Save and approve text");
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Campaigns page: saving the UK legitimate-interest assessment", () => {
  it("sends the campaign and the typed text to campaigns.set-li-assessment", async () => {
    const context = { companyId: COMPANY, companyPrefix: "PAR", userId: "user-owner", entityId: null, entityType: null, projectId: null };
    act(() => root.render(createElement(CampaignsPage, { context })));
    await settle();
    expect(field()).not.toBeNull();
    await type("A new assessment.");
    await act(async () => { save()!.click(); });
    await settle();
    expect(saved).toEqual([{ campaignId: "c1", text: "A new assessment." }]);
  });
});
