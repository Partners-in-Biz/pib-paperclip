// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanningCanvasEngageResults, PlanningCanvasPollData, PlanningCanvasTimerData } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { PollNode } from "@/components/planning-canvas/nodes/PollNode";
import { TimerNode, formatClock, timerRemainingSec } from "@/components/planning-canvas/nodes/TimerNode";
import { moveItem } from "@/components/planning-canvas/panels/engage/EngageAnswer";
import { parseServerMessage } from "@/components/planning-canvas/realtime/realtime-protocol";

const results = vi.fn();
const reactions = vi.fn();
const answer = vi.fn();
vi.mock("@/api/planning-canvas-engage", async (orig) => ({
  ...(await orig<typeof import("@/api/planning-canvas-engage")>()),
  planningCanvasEngageApi: {
    results: (...a: unknown[]) => results(...a),
    reactions: (...a: unknown[]) => reactions(...a),
    answer: (...a: unknown[]) => answer(...a),
    createSession: vi.fn(),
    closeSession: vi.fn(),
  },
}));

const flush = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const session = (over: Record<string, unknown> = {}) => ({
  id: "s1", boardId: "b1", itemKey: "p1", mode: "poll", anonymous: false, question: "Lunch?",
  options: [{ id: "a", label: "Pizza" }, { id: "b", label: "Sushi" }], maxVotes: null, scaleMax: null, status: "open",
  createdAt: "2026-12-20T10:00:00Z", closedAt: null, ...over,
});
const res = (over: Omit<Partial<PlanningCanvasEngageResults>, "session"> & { session?: Record<string, unknown> } = {}) => ({
  answerCount: 4,
  results: { mode: "poll", counts: [{ id: "a", count: 3 }, { id: "b", count: 1 }] },
  ...over,
  session: session(over.session),
}) as unknown as PlanningCanvasEngageResults;

function mount(node: "poll" | "timer", access: "edit" | "comment" | "view", data: PlanningCanvasPollData | PlanningCanvasTimerData) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const setNodeData = vi.fn();
  const ctx = {
    current: {
      activeBoard: { id: "b1", scope: "company", memberAccess: access },
      selectedCompanyId: "c1",
      nodeById: new Map(),
      opStore: { setNodeData, flush: vi.fn(async () => undefined) },
    },
  } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => root.render(
    <QueryClientProvider client={client}>
      <CanvasRefContext.Provider value={ctx}>
        {node === "poll" ? <PollNode nodeKey="p1" data={data as PlanningCanvasPollData} /> : <TimerNode nodeKey="t1" data={data as PlanningCanvasTimerData} />}
      </CanvasRefContext.Provider>
    </QueryClientProvider>,
  ));
  return { host, setNodeData, done: () => act(() => root.unmount()) };
}
const poll = (over: Partial<PlanningCanvasPollData> = {}): PlanningCanvasPollData => ({ mode: "poll", question: "Lunch?", sessionId: "s1", ...over });
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label) || b.getAttribute("aria-label") === label);

beforeEach(() => {
  results.mockReset();
  answer.mockReset().mockResolvedValue({ ok: true });
  reactions.mockReset().mockResolvedValue({ reactions: [] });
});
afterEach(() => { document.body.innerHTML = ""; });

describe("PollNode (wave 4 / 15a)", () => {
  it("gives a view-only person results and no answer controls", async () => {
    results.mockResolvedValue(res());
    const m = mount("poll", "view", poll());
    await flush();
    expect(m.host.textContent).toContain("Pizza");
    expect(m.host.querySelector("[data-testid=engage-answer]")).toBeNull();
    expect(button("Close")).toBeUndefined();
    m.done();
  });

  it("gives a comment-level person answer controls and posts the answer", async () => {
    results.mockResolvedValue(res());
    const m = mount("poll", "comment", poll());
    await flush();
    expect(m.host.querySelector("[data-testid=engage-answer]")).not.toBeNull();
    act(() => (m.host.querySelector("[data-testid=engage-answer] button") as HTMLButtonElement).click());
    await flush();
    expect(answer).toHaveBeenCalledWith("c1", "b1", "s1", "a");
    m.done();
  });

  it("shows the hidden-from-others wording on an anonymous session, never a bare Anonymous, and no names", async () => {
    results.mockResolvedValue(res({ session: { anonymous: true } }));
    const m = mount("poll", "comment", poll());
    await flush();
    expect(m.host.textContent).toContain("Hidden from other people on this board. The workspace operator can technically link answers to people.");
    expect(m.host.textContent).not.toMatch(/\bAnonymous\b/);
    expect(m.host.querySelector("[data-testid=engage-named-answers]")).toBeNull();
    m.done();
  });

  it("shows names only for a named session", async () => {
    results.mockResolvedValue(res({ answers: [{ userId: "u9", name: "Dana", answer: "a" }] }));
    const m = mount("poll", "view", poll());
    await flush();
    expect(m.host.querySelector("[data-testid=engage-named-answers]")?.textContent).toBe("Dana: Pizza");
    m.done();
  });

  it("shows 'n answers, results at 3' and no bars while an anonymous session has too few answers", async () => {
    results.mockResolvedValue({ session: session({ anonymous: true }), answerCount: 2 });
    const m = mount("poll", "view", poll());
    await flush();
    expect(m.host.querySelector("[data-testid=engage-under-min]")?.textContent).toBe("2 answers, results at 3");
    expect(m.host.querySelector(".bg-primary")).toBeNull();
    m.done();
  });

  it("takes the question from the session row, not the node", async () => {
    results.mockResolvedValue(res());
    const m = mount("poll", "view", poll({ question: "Edited since" }));
    await flush();
    expect(m.host.textContent).toContain("Lunch?");
    expect(m.host.textContent).not.toContain("Edited since");
    m.done();
  });

  it("draws word-cloud text as text: a <b> input stays literal", async () => {
    results.mockResolvedValue(res({ session: { mode: "wordcloud", options: [] }, results: { mode: "wordcloud", terms: [{ text: "<b>bold</b>", count: 2 }, { text: "calm", count: 1 }] } }));
    const m = mount("poll", "view", poll({ mode: "wordcloud" }));
    await flush();
    const cloud = m.host.querySelector("[data-testid=engage-wordcloud]")!;
    expect(cloud.textContent).toContain("<b>bold</b>");
    expect(cloud.querySelector("b")).toBeNull();
    m.done();
  });

  it("draws a placeholder and hides nothing else when engage is switched off", async () => {
    reactions.mockRejectedValue(new ApiError("Engage is switched off", 403, { error: "Engage is switched off", details: { code: "canvas_engage_disabled" } }));
    const m = mount("poll", "edit", poll());
    await flush();
    expect(m.host.querySelector("[data-testid=engage-off]")).not.toBeNull();
    expect(results).not.toHaveBeenCalled();
    m.done();
  });

  it("lets an editor without a session fill in a poll and start it", async () => {
    const m = mount("poll", "edit", { mode: "poll", question: "" });
    await flush();
    expect(button("Start session")).toBeTruthy();
    expect((button("Start session") as HTMLButtonElement).disabled).toBe(true);
    expect(m.host.textContent).not.toMatch(/\bAnonymous\b/);
    m.done();
  });
});

describe("TimerNode and helpers", () => {
  it("derives the countdown from startedAt and from the paused remainder", () => {
    const now = Date.parse("2026-12-20T10:01:00Z");
    expect(timerRemainingSec({ durationSec: 300, startedAt: "2026-12-20T10:00:00Z" }, now)).toBe(240);
    expect(timerRemainingSec({ durationSec: 300, startedAt: "2026-12-20T09:00:00Z" }, now)).toBe(0);
    expect(timerRemainingSec({ durationSec: 300, pausedRemainingSec: 90 }, now)).toBe(90);
    expect(timerRemainingSec({ durationSec: 300 }, now)).toBe(300);
    expect(formatClock(75)).toBe("1:15");
  });

  it("gives an editor start, pause and reset as node data changes, and a viewer none", async () => {
    const e = mount("timer", "edit", { durationSec: 300 });
    act(() => (button("Start timer") as HTMLButtonElement).click());
    expect(e.setNodeData).toHaveBeenCalledWith("t1", { durationSec: 300, startedAt: expect.any(String) });
    act(() => (button("Reset timer") as HTMLButtonElement).click());
    expect(e.setNodeData).toHaveBeenLastCalledWith("t1", { durationSec: 300 });
    e.done();
    document.body.innerHTML = "";
    const v = mount("timer", "view", { durationSec: 300 });
    expect(v.host.querySelector("[data-testid=timer-readout]")?.textContent).toBe("5:00");
    expect(button("Start timer")).toBeUndefined();
    expect(button("Sound off")).toBeTruthy();
    v.done();
  });

  it("reorders a ranking and reads engage.changed from the socket", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b"], 0, 5)).toEqual(["a", "b"]);
    expect(parseServerMessage(JSON.stringify({ type: "engage.changed", sessionId: "s1" }))).toEqual({ type: "engage.changed", sessionId: "s1" });
    expect(parseServerMessage(JSON.stringify({ type: "engage.changed", sessionId: 5 }))).toBeNull();
  });
});
