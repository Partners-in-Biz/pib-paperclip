// @vitest-environment jsdom
/** S5-13: the real CampaignDetail shows the assessment field to the company owner only (`canWrite`). */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignDetail, type CampaignDetailData, type DetailActions } from "../src/ui/detail.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function data(canWrite: boolean): CampaignDetailData {
  return {
    campaign: { id: "c1", name: "Cold pilot", description: "", status: "draft", audienceTags: ["expo"], audienceMode: "tags", approvalIssueId: null, approvalStatus: null, steps: [{ position: 1, delayDays: 0, subject: "Hi", body: "Hello" }], stats: { enrolled: 0, running: 0, done: 0 } },
    approval: null, audience: { matching: 3, willGet: 3, leftOut: 0, sample: [] }, enrolled: { total: 0, running: 0, done: 0, stopped: 0, sample: [] },
    next: { at: null, stepPosition: null, contacts: 0, waitingOnAgent: 0, sending: 0 } as never,
    liAssessment: { text: "We sell to UK firms.", canWrite },
  };
}
const actions = (over: Partial<DetailActions>): DetailActions => ({
  busy: false, onRequestApproval() {}, onLaunch() {}, onAddStep() {}, onPause() {}, onResume() {}, onEnrollNew() {}, onComplete() {}, onAb() {}, onApprove() {}, onSendBack() {}, ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ""; });

async function render(canWrite: boolean, onSaveAssessment: (text: string) => void) {
  await act(async () => { root.render(createElement(CampaignDetail, { data: data(canWrite), actions: actions({ onSaveAssessment }), linkFor: (href: string) => ({ href }) })); });
}
const field = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Legitimate-interest assessment (UK)']");
const save = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Save and approve text");
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("CampaignDetail: the UK legitimate-interest assessment", () => {
  it("anyone else reads the text and gets no field or button", async () => {
    await render(false, vi.fn());
    expect(document.body.textContent).toContain("We sell to UK firms.");
    expect(document.body.textContent).toContain("Only the company owner can write it.");
    expect(field()).toBeNull();
    expect(save()).toBeUndefined();
  });

  it("the owner edits and saves; Save is disabled while unchanged", async () => {
    const onSave = vi.fn();
    await render(true, onSave);
    expect(field()!.value).toBe("We sell to UK firms.");
    expect(save()!.disabled).toBe(true);
    await type("A new assessment.");
    expect(save()!.disabled).toBe(false);
    await act(async () => { save()!.click(); });
    expect(onSave).toHaveBeenCalledWith("A new assessment.");
  });
});
