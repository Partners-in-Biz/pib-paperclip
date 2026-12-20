// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { FlowNode } from "@/components/planning-canvas/nodes/FlowNode";

const run = vi.fn();
const runs = vi.fn();
const getBoard = vi.fn();
const getCost = vi.fn();
vi.mock("@/lib/router", () => ({ Link: ({ children, to }: { children: unknown; to: string }) => <a href={to}>{children as never}</a> }));
vi.mock("@/api/planning-canvas-flows", () => ({ planningCanvasFlowsApi: { run: (...a: unknown[]) => run(...a), runs: (...a: unknown[]) => runs(...a) } }));
vi.mock("@/api/planningCanvases", () => ({ planningCanvasesApi: { get: (...a: unknown[]) => getBoard(...a) } }));
vi.mock("@/api/issues", () => ({ issuesApi: { getCostSummary: (...a: unknown[]) => getCost(...a) } }));
vi.mock("@/components/planning-canvas/panels/sharing/useSessionUserId", () => ({ useSessionUserId: () => "u1" }));
vi.mock("@/components/AgentPicker", () => ({
  AgentPicker: ({ agents, value, onChange }: { agents: { id: string; name: string }[]; value: string; onChange: (id: string) => void }) => (
    <select aria-label="Agent to run the flow" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Pick</option>
      {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select>
  ),
}));

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const AGENTS = [{ id: "a1", name: "Ada", status: "idle" }];
const boardWith = (steps: string[], version: number, agentId?: string) => ({ items: [{ key: "f1", version, deletedAt: null, data: { itemType: "node", key: "f1", kind: "flow", data: { steps, ...(agentId ? { agentId } : {}) } } }] });

function mount(access: "edit" | "comment" | "view", data: { steps: string[]; agentId?: string } = { steps: ["Draft", "Send"] }, viewer?: "view" | "comment" | "edit" | "admin") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const setNodeData = vi.fn();
  const ctx = {
    current: {
      activeBoard: { id: "b1", scope: "company", memberAccess: access, ...(viewer ? { access: viewer } : {}) },
      selectedCompanyId: "c1",
      agents: AGENTS,
      opStore: { setNodeData, flush: vi.fn(async () => undefined) },
    },
  } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => root.render(<QueryClientProvider client={client}><CanvasRefContext.Provider value={ctx}><FlowNode nodeKey="f1" data={data} title="Weekly" /></CanvasRefContext.Provider></QueryClientProvider>));
  return { host, setNodeData, done: () => act(() => root.unmount()) };
}
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label) || b.getAttribute("aria-label") === label) as HTMLButtonElement | undefined;

beforeEach(() => {
  run.mockReset();
  runs.mockReset().mockResolvedValue({ runs: [] });
  getBoard.mockReset();
  getCost.mockReset();
});
afterEach(() => { document.body.innerHTML = ""; });

describe("FlowNode (wave 3 / 6)", () => {
  it("shows Run to an admin viewer on a board shared at comment, and none to a comment viewer", () => {
    const admin = mount("comment", undefined, "admin");
    expect(button("Run flow")).toBeTruthy();
    admin.done();
    document.body.innerHTML = "";
    const commenter = mount("comment", undefined, "comment");
    expect(button("Run flow")).toBeUndefined();
    commenter.done();
  });

  it("shows no Run to a viewer or a commenter, and no step inputs", () => {
    for (const access of ["view", "comment"] as const) {
      const m = mount(access);
      expect(button("Run flow")).toBeUndefined();
      expect(m.host.querySelector("input")).toBeNull();
      expect(m.host.textContent).toContain("Draft");
      expect(run).not.toHaveBeenCalled();
      expect(getBoard).not.toHaveBeenCalled();
      m.done();
    }
  });

  it("lets an editor edit a step on blur as a node data change", () => {
    const m = mount("edit");
    const input = m.host.querySelector("input[aria-label='Step 1']") as HTMLInputElement;
    act(() => input.focus());
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => { set.call(input, "Draft it"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => input.blur());
    expect(m.setNodeData).toHaveBeenCalledWith("f1", { steps: ["Draft it", "Send"] });
    m.done();
  });

  it("never sends zero steps: the last step has no remove button and an empty commit restores it", () => {
    const m = mount("edit", { steps: ["Only"] });
    expect(m.host.querySelector("[aria-label='Remove step 1']")).toBeNull();
    const input = m.host.querySelector("input[aria-label='Step 1']") as HTMLInputElement;
    act(() => input.focus());
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => { set.call(input, "  "); input.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => input.blur());
    expect(m.setNodeData).not.toHaveBeenCalled();
    expect((m.host.querySelector("input[aria-label='Step 1']") as HTMLInputElement).value).toBe("Only");
    m.done();
  });

  it("removes a step while more than one remain", () => {
    const m = mount("edit");
    act(() => (m.host.querySelector("[aria-label='Remove step 1']") as HTMLButtonElement).click());
    expect(m.setNodeData).toHaveBeenCalledWith("f1", { steps: ["Send"] });
    m.done();
  });

  it("opens the confirm dialog with the steps at the server version and posts baseVersion and a request id", async () => {
    getBoard.mockResolvedValue(boardWith(["Draft", "Send"], 4));
    run.mockResolvedValue({ runIssueId: "i1", runIdentifier: "PAR-9", agentId: "a1", repeat: false });
    const m = mount("edit");
    act(() => button("Run flow")!.click());
    await flush();
    expect(document.querySelector("[data-testid=flow-run-steps]")!.textContent).toBe("DraftSend");
    expect(document.body.textContent).toContain("The run works for you");
    const select = document.querySelector("select") as HTMLSelectElement;
    act(() => { select.value = "a1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    act(() => button("Confirm and run")!.click());
    await flush();
    expect(run).toHaveBeenCalledWith("c1", "b1", "f1", { baseVersion: 4, clientRequestId: expect.any(String), agentId: "a1" });
    expect(document.body.textContent).toContain("Open PAR-9");
    m.done();
  });

  it("reloads the steps on flow_changed and asks again", async () => {
    getBoard.mockResolvedValueOnce(boardWith(["Draft"], 2, "a1")).mockResolvedValueOnce(boardWith(["Draft", "Check"], 3, "a1"));
    run.mockRejectedValueOnce(new ApiError("changed", 409, { error: "flow_changed" })).mockResolvedValueOnce({ runIssueId: "i1", runIdentifier: null, agentId: "a1", repeat: false });
    const m = mount("edit", { steps: ["Draft"], agentId: "a1" });
    act(() => button("Run flow")!.click());
    await flush();
    act(() => button("Confirm and run")!.click());
    await flush();
    expect(document.querySelector("[data-testid=flow-run-problem]")!.textContent).toContain("changed");
    expect(document.querySelector("[data-testid=flow-run-steps]")!.textContent).toBe("DraftCheck");
    act(() => button("Confirm and run")!.click());
    await flush();
    expect(run).toHaveBeenLastCalledWith("c1", "b1", "f1", { baseVersion: 3, clientRequestId: expect.any(String) });
    m.done();
  });

  it("reloads on the real flow_changed body, where the code is in details", async () => {
    getBoard.mockResolvedValueOnce(boardWith(["Draft"], 2, "a1")).mockResolvedValueOnce(boardWith(["Draft", "Check"], 3, "a1"));
    const body = { error: "The flow changed after you confirmed it; review the steps and run again", details: { code: "flow_changed", version: 3 } };
    run.mockRejectedValueOnce(new ApiError(body.error, 409, body)).mockResolvedValueOnce({ runIssueId: "i1", runIdentifier: null, agentId: "a1", repeat: false });
    const m = mount("edit", { steps: ["Draft"], agentId: "a1" });
    act(() => button("Run flow")!.click());
    await flush();
    act(() => button("Confirm and run")!.click());
    await flush();
    expect(document.querySelector("[data-testid=flow-run-problem]")!.textContent).toContain("changed");
    expect(document.querySelector("[data-testid=flow-run-steps]")!.textContent).toBe("DraftCheck");
    act(() => button("Confirm and run")!.click());
    await flush();
    expect(run).toHaveBeenLastCalledWith("c1", "b1", "f1", { baseVersion: 3, clientRequestId: expect.any(String) });
    expect(document.body.textContent).toContain("Started");
    m.done();
  });

  it("shows rate limit and switched-off as messages, and hides Run after off", async () => {
    getBoard.mockResolvedValue(boardWith(["Draft"], 2, "a1"));
    run.mockRejectedValueOnce(new ApiError("x", 429, { error: "canvas_flow_rate_limited" })).mockRejectedValueOnce(new ApiError("x", 403, { error: "canvas_flow_disabled" }));
    const m = mount("edit", { steps: ["Draft"], agentId: "a1" });
    act(() => button("Run flow")!.click());
    await flush();
    act(() => button("Confirm and run")!.click());
    await flush();
    expect(document.querySelector("[data-testid=flow-run-problem]")!.textContent).toContain("Too many flow runs");
    act(() => button("Confirm and run")!.click());
    await flush();
    expect(document.querySelector("[data-testid=flow-run-problem]")!.textContent).toContain("switched off");
    act(() => button("Cancel")!.click());
    await flush();
    expect(button("Run flow")).toBeUndefined();
    m.done();
  });

  it("lists runs with status, runner, issue link and the cost as text", async () => {
    runs.mockResolvedValue({ runs: [{ issueId: "i1", identifier: "PAR-9", status: "in_progress", runnerUserId: "u1", createdAt: new Date().toISOString() }] });
    getCost.mockResolvedValue({ costCents: 125 });
    const m = mount("view");
    act(() => button("Run history")!.click());
    for (let i = 0; i < 6 && !document.querySelector("[data-testid=flow-run-cost]"); i++) await flush();
    const hist = document.querySelector("[data-testid=flow-history]")!;
    expect(hist.textContent).toContain("in progress");
    expect(hist.textContent).toContain("Run by you");
    expect(hist.querySelector("a")!.getAttribute("href")).toBe("/issues/PAR-9");
    expect(document.querySelector("[data-testid=flow-run-cost]")!.textContent).toBe("$1.25 cost so far, no cap");
    m.done();
  });
});
