// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  PLANNING_CANVAS_BLUEPRINTS,
  PLANNING_CANVAS_CHAT_ERROR_CODES,
  planningCanvasChatMessageSchema,
  planningCanvasFromBlueprintSchema,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlueprintsDialog } from "./BlueprintsDialog";
import { blueprintLayout } from "./BlueprintPreview";
import { stubSearchableSelectDom, pickSearchableOption } from "@/test-utils/searchable-select";

const fromBlueprint = vi.hoisted(() => vi.fn());
const sendChat = vi.hoisted(() => vi.fn());
const listTemplates = vi.hoisted(() => vi.fn());
const createFromTemplate = vi.hoisted(() => vi.fn());
vi.mock("@/api/planningCanvases", () => ({ planningCanvasesApi: { fromBlueprint, sendChat } }));
vi.mock("@/api/planning-canvas-templates", () => ({ planningCanvasTemplatesApi: { list: listTemplates, createBoard: createFromTemplate } }));

const TEMPLATES = [
  { id: "t-mine", scope: "personal", name: "Weekly retro", description: "Looking back", tags: ["team", "ritual"], itemCount: 12 },
  { id: "t-co", scope: "company", name: "Client onboarding", description: "First two weeks", tags: ["sales"], itemCount: 30 },
];

let container: HTMLDivElement;
let root: Root;
const agentId = "11111111-1111-4111-8111-111111111111";
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  fromBlueprint.mockReset();
  sendChat.mockReset();
  createFromTemplate.mockReset();
  listTemplates.mockReset();
  listTemplates.mockResolvedValue({ templates: TEMPLATES });
  stubSearchableSelectDom();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("blueprints", () => {
  const mountDialog = async (over: Record<string, unknown> = {}) => {
    const client = (over.queryClient as QueryClient | undefined) ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const c = {
      blueprintsOpen: true,
      setBlueprintsOpen: vi.fn(),
      selectedCompanyId: "c1",
      agents: [{ id: agentId, name: "Sam", status: "idle" }],
      pushToast: vi.fn(),
      queryClient: client,
      setActiveBoardId: vi.fn(),
      ...over,
    };
    await act(async () => root.render(<QueryClientProvider client={client}><BlueprintsDialog c={c as never} /></QueryClientProvider>));
    await flush();
    return c;
  };
  const radios = () => [...document.body.querySelectorAll<HTMLElement>('[role="radio"]')].map((r) => r.textContent ?? "");
  const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) =>
    act(async () => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const button = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(label))!;

  it("lists the blueprints and playbooks plus the saved templates in one gallery", async () => {
    await mountDialog();
    expect(radios()).toHaveLength(PLANNING_CANVAS_BLUEPRINTS.length + TEMPLATES.length);
    expect(radios().some((t) => t.includes("Weekly retro") && t.includes("Mine"))).toBe(true);
    expect(radios().some((t) => t.includes("Client onboarding") && t.includes("Company"))).toBe(true);
  });

  it("filters by chip", async () => {
    await mountDialog();
    await act(async () => button("Blueprints").click());
    expect(radios()).toHaveLength(11);
    expect(radios().some((t) => t.includes("UX research"))).toBe(true);
    await act(async () => button("Playbooks").click());
    expect(radios()).toHaveLength(9);
    expect(radios().some((t) => t.includes("Brand campaign playbook"))).toBe(true);
    await act(async () => button("Workshops").click());
    expect(radios()).toHaveLength(4);
    expect(radios().some((t) => t.includes("Retro with dot voting"))).toBe(true);
    await act(async () => button("Wireframes").click());
    expect(radios()).toHaveLength(3);
    expect(radios().some((t) => t.includes("Mobile app wireframe"))).toBe(true);
    await act(async () => button("Templates").click());
    expect(radios()).toHaveLength(TEMPLATES.length);
    expect(radios().some((t) => t.includes("Weekly retro"))).toBe(true);
    expect(radios().some((t) => t.includes("Client onboarding"))).toBe(true);
    await act(async () => button("All").click());
    expect(radios()).toHaveLength(27 + TEMPLATES.length);
  });

  it("searches name, description and tags, and says when nothing matches", async () => {
    await mountDialog();
    const box = document.body.querySelector<HTMLInputElement>('input[type="search"]')!;
    await type(box, "weekly");
    expect(radios()).toEqual([expect.stringContaining("Weekly retro")]);
    await type(box, "FIRST two");
    expect(radios()).toEqual([expect.stringContaining("Client onboarding")]);
    await type(box, "ritual");
    expect(radios()).toEqual([expect.stringContaining("Weekly retro")]);
    await type(box, "zzzz");
    expect(radios()).toHaveLength(0);
    expect(document.body.textContent).toContain("Nothing matches");
  });

  it("creates a board from a template", async () => {
    createFromTemplate.mockResolvedValue({ board: { id: "nb", title: "x" }, templateId: "t-mine", itemCount: 12, replayed: false });
    const c = await mountDialog();
    await act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent?.includes("Weekly retro"))!.click());
    await act(async () => button("Create board").click());
    await flush();
    expect(createFromTemplate).toHaveBeenCalledWith("c1", expect.objectContaining({ templateId: "t-mine" }));
    expect(fromBlueprint).not.toHaveBeenCalled();
    expect(sendChat).not.toHaveBeenCalled();
    expect(c.setActiveBoardId).toHaveBeenCalledWith("nb");
  });

  it("Fill with AI creates the board, then sends exactly one message with one clientRequestId", async () => {
    fromBlueprint.mockResolvedValue({ replayed: false, blueprintId: "sprint_plan", board: { id: "b-new", title: "t" }, parentIssue: null, issues: [] });
    sendChat.mockResolvedValue({ threadIssueId: "th" });
    const c = await mountDialog();
    const fill = button("Fill with AI");
    expect(fill.disabled).toBe(true);
    await type(document.body.querySelector<HTMLTextAreaElement>("#gallery-fill-prompt")!, "Plan a launch");
    await act(async () => {
      button("Fill with AI").click();
      button("Fill with AI").click(); // double click before the pending state renders
    });
    await flush();
    expect(fromBlueprint).toHaveBeenCalledTimes(1);
    expect(sendChat).toHaveBeenCalledTimes(1);
    const [companyId, boardId, sent] = sendChat.mock.calls[0]!;
    expect([companyId, boardId]).toEqual(["c1", "b-new"]);
    expect(sent).toMatchObject({ agentId, body: "Plan a launch", context: { itemKeys: [] } });
    expect(sent.clientRequestId).toEqual(expect.any(String));
    expect(planningCanvasChatMessageSchema.safeParse(sent).success).toBe(true);
    expect(c.setActiveBoardId).toHaveBeenCalledWith("b-new");
  });

  it("keeps the board and says so when the message fails", async () => {
    fromBlueprint.mockResolvedValue({ replayed: false, blueprintId: "sprint_plan", board: { id: "b-new", title: "t" }, parentIssue: null, issues: [] });
    sendChat.mockRejectedValue(new Error("Agent is busy"));
    const c = await mountDialog();
    await type(document.body.querySelector<HTMLTextAreaElement>("#gallery-fill-prompt")!, "Plan a launch");
    await act(async () => button("Fill with AI").click());
    await flush();
    expect(c.setActiveBoardId).toHaveBeenCalledWith("b-new");
    expect(c.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "error", body: "Agent is busy" }));
  });

  it("hides Fill with AI once chat answers that it is off", async () => {
    fromBlueprint.mockResolvedValue({ replayed: false, blueprintId: "sprint_plan", board: { id: "b-new", title: "t" }, parentIssue: null, issues: [] });
    sendChat.mockRejectedValue(new ApiError("Board chat is switched off", 403, {
        error: "Board chat is switched off",
        code: PLANNING_CANVAS_CHAT_ERROR_CODES.disabled,
        details: { code: PLANNING_CANVAS_CHAT_ERROR_CODES.disabled },
      }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountDialog({ queryClient });
    await type(document.body.querySelector<HTMLTextAreaElement>("#gallery-fill-prompt")!, "Plan a launch");
    await act(async () => button("Fill with AI").click());
    await flush();
    await mountDialog({ queryClient });
    expect(document.body.querySelector("#gallery-fill-prompt")).toBeNull();
  });

  it("hides Fill with AI when there is no agent to pick", async () => {
    await mountDialog({ agents: [{ id: agentId, name: "Gone", status: "terminated" }] });
    expect(document.body.querySelector("#gallery-fill-prompt")).toBeNull();
    expect(radios()).toHaveLength(29);
  });

  it("lays out all twenty-seven built-ins", () => {
    expect(PLANNING_CANVAS_BLUEPRINTS).toHaveLength(27);
    for (const bp of PLANNING_CANVAS_BLUEPRINTS) {
      const layout = blueprintLayout(bp);
      expect(layout.width).toBeGreaterThan(0);
      expect(layout.height).toBeGreaterThan(0);
    }
  });

  it("applies the ticked nodes with assignees and opens the new board", async () => {
    const board = { id: "b-new", title: "Sprint plan" };
    fromBlueprint.mockResolvedValue({ replayed: false, blueprintId: "sprint_plan", board, parentIssue: null, issues: [] });
    const setActiveBoardId = vi.fn();
    const setBlueprintsOpen = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const c = {
      blueprintsOpen: true,
      setBlueprintsOpen,
      selectedCompanyId: "c1",
      agents: [{ id: agentId, name: "Sam", status: "idle" }],
      pushToast: vi.fn(),
      queryClient: client,
      setActiveBoardId,
    } as never;
    await act(async () => root.render(<QueryClientProvider client={client}><BlueprintsDialog c={c} /></QueryClientProvider>));
    const body = document.body;
    const off = body.querySelector<HTMLButtonElement>('button[aria-label="Create an issue for Story 2"]')!;
    await act(async () => off.click());
    await pickSearchableOption(body, "Assign Story 1 to", "Sam");
    const create = [...body.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Create board"))!;
    await act(async () => create.click());
    await flush();
    const sent = fromBlueprint.mock.calls[0]![1];
    expect(planningCanvasFromBlueprintSchema.safeParse(sent).success).toBe(true);
    expect(sent.parentIssue).toBe(true);
    expect(sent.issues).toEqual([{ key: "story-1", assigneeAgentId: agentId }, { key: "story-3" }, { key: "story-4" }]);
    expect(setActiveBoardId).toHaveBeenCalledWith("b-new");
    expect(setBlueprintsOpen).toHaveBeenCalledWith(false);
  });

  it("applies the 90-day sprint with a client title", async () => {
    const board = { id: "b-sprint", title: "Acme: 90-day sprint" };
    fromBlueprint.mockResolvedValue({ replayed: false, blueprintId: "ninety_day_sprint", board, parentIssue: null, issues: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const c = {
      blueprintsOpen: true,
      setBlueprintsOpen: vi.fn(),
      selectedCompanyId: "c1",
      agents: [],
      pushToast: vi.fn(),
      queryClient: client,
      setActiveBoardId: vi.fn(),
    } as never;
    await act(async () => root.render(<QueryClientProvider client={client}><BlueprintsDialog c={c} /></QueryClientProvider>));
    const body = document.body;
    const radio = [...body.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent?.includes("90-day sprint"))!;
    await act(async () => radio.click());
    const input = body.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Acme: 90-day sprint");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const create = [...body.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Create board"))!;
    await act(async () => create.click());
    await flush();
    const sent = fromBlueprint.mock.calls[0]![1];
    expect(planningCanvasFromBlueprintSchema.safeParse(sent).success).toBe(true);
    expect(sent.blueprintId).toBe("ninety_day_sprint");
    expect(sent.title).toBe("Acme: 90-day sprint");
  });
});
