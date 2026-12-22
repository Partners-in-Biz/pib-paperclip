// @vitest-environment jsdom
/**
 * Stage 4c: the real CampaignDetail mounts Add people, the client's list and the new-people panel (not just the parts on
 * their own). Removing the mount in `ui/detail.tsx` must fail here.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASK_LAUNCH_AGAIN } from "../src/detail.js";
import { CampaignDetail, type CampaignDetailData, type DetailActions } from "../src/ui/detail.js";
import type { AddPeopleApi } from "../src/ui/add-people.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function data(status: string, extra: Partial<CampaignDetailData["campaign"]> = {}, more: Partial<CampaignDetailData> = {}): CampaignDetailData {
  return {
    campaign: { id: "c1", name: "Expo", description: "", status, audienceTags: ["expo"], audienceMode: "tags", approvalIssueId: null, approvalStatus: null, steps: [{ position: 1, delayDays: 0, subject: "Hi", body: "Hello" }], stats: { enrolled: 0, running: 0, done: 0 }, ...extra },
    approval: null, audience: { matching: 3, willGet: 3, leftOut: 0, sample: [] }, enrolled: { total: 0, running: 0, done: 0, stopped: 0, sample: [] },
    next: { at: null, stepPosition: null, contacts: 0, waitingOnAgent: 0, sending: 0 } as never,
    ...more,
  };
}
function api(): AddPeopleApi {
  return {
    preview: vi.fn(), importFile: vi.fn(), addOne: vi.fn(), contacts: vi.fn(async () => ({ tag: "expo", tags: [], contacts: [] })), tick: vi.fn(), runCrm: vi.fn(),
    members: vi.fn(async () => ({ members: [{ name: "Ada", email: "ada@expo.test", phone: null, reach: { email: true, sms: false, whatsapp: false } }] })),
  } as unknown as AddPeopleApi;
}
const actions = (over: Partial<DetailActions> = {}): DetailActions => ({
  busy: false, onRequestApproval() {}, onLaunch() {}, onAddStep() {}, onPause() {}, onResume() {}, onEnrollNew() {}, onComplete() {}, onAb() {}, onApprove() {}, onSendBack() {}, ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ""; });

async function render(d: CampaignDetailData, a: DetailActions) {
  await act(async () => { root.render(createElement(CampaignDetail, { data: d, actions: a, linkFor: (href: string) => ({ href }) })); });
  for (let i = 0; i < 3; i++) await act(async () => { for (let j = 0; j < 20; j++) await Promise.resolve(); });
}
const button = (text: RegExp) => [...document.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""));

describe("CampaignDetail mounts Add people", () => {
  it("an own draft has the button, and Pick from CRM in its dialog", async () => {
    await render(data("draft"), actions({ addPeople: api() }));
    await act(async () => { button(/^Add people$/)!.click(); });
    expect(document.body.textContent).toContain("Pick from CRM");
  });

  it("a client draft has the button without Pick from CRM, and shows the client's list", async () => {
    await render(data("draft", { audienceMode: "client_list", client: { kind: "company", id: "acme", name: "Acme" } }), actions({ addPeople: api() }));
    expect(document.body.textContent).toContain("1 person on the client's list");
    await act(async () => { button(/^Add people$/)!.click(); });
    expect(document.body.textContent).not.toContain("Pick from CRM");
    expect(document.body.textContent).toContain("Import a file");
  });

  it("a completed campaign, and a page without the api, have no button", async () => {
    await render(data("completed"), actions({ addPeople: api() }));
    expect(button(/^Add people$/)).toBeUndefined();
    await act(async () => root.render(null));
    await render(data("draft"), actions());
    expect(button(/^Add people$/)).toBeUndefined();
  });

  it("a launched campaign shows the new people and Enroll calls the page with that contact", async () => {
    const onEnrollPerson = vi.fn();
    await render(data("active", {}, { newPeopleCount: 1, newPeople: [{ contactId: "uma", name: "Uma Gone", email: "uma@x.test" }] }), actions({ addPeople: api(), onEnrollPerson }));
    expect(document.body.textContent).toContain("1 new person matches this audience");
    await act(async () => { button(/^Enroll$/)!.click(); });
    expect(onEnrollPerson).toHaveBeenCalledWith("uma");
  });
});

describe("an ICP campaign's two approvals (S5-07)", () => {
  const shown = async (approvalKind: "tranche" | "launch", approvalStatus: string, launchError: string | null = null) => {
    const onRequestApproval = vi.fn();
    const onLaunch = vi.fn();
    await render(
      data("draft", { icpId: "icp1", audienceTags: [], approvalIssueId: "i1", approvalStatus, approvalKind, launchError }, { approval: { issueId: "i1", identifier: "PAR-1", status: approvalStatus, withPerson: true, withAgent: false } }),
      actions({ onRequestApproval, onLaunch }),
    );
    expect(container.textContent).toContain("The approved leads added to the CRM");
    expect(container.textContent).not.toContain("All contacts");
    return { onRequestApproval, onLaunch };
  };

  it("approved leads offer the launch approval, never a launch", async () => {
    const a = await shown("tranche", "done");
    expect(button(/^Launch|Approve and launch/)).toBeUndefined();
    await act(async () => { button(/^Request launch approval$/)!.click(); });
    expect(a.onRequestApproval).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("the leads, approved");
  });

  it("waiting for the leads: Approve the leads, and nothing about launching", async () => {
    await shown("tranche", "in_review");
    expect(button(/^Approve the leads$/)).toBeDefined();
    expect(button(/launch/i)).toBeUndefined();
  });

  it.each([["in_review", null], ["done", `The leads added to the CRM changed since the launch approval. ${ASK_LAUNCH_AGAIN}`]])("a launch approval that is %s can be asked for again", async (status, error) => {
    const a = await shown("launch", status!, error);
    // Launching again fails the same way, so the box must not point there.
    expect(container.textContent).not.toMatch(/Fix that, then/);
    if (error) expect(container.textContent).toContain("Click “Ask for a new launch approval” below.");
    await act(async () => { button(/^Ask for a new launch approval$/)!.click(); });
    expect(a.onRequestApproval).toHaveBeenCalledOnce();
    expect(a.onLaunch).not.toHaveBeenCalled();
  });
});
