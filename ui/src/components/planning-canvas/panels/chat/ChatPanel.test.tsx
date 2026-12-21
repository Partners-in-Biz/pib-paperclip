// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

const sendChat = vi.fn();
const uploadFiles = vi.fn();
const uploadImage = vi.fn(async (..._a: unknown[]) => ({ contentPath: "/api/assets/img-1" }));
const uploadAttachment = vi.fn(async (..._a: unknown[]) => ({ id: "att-1", contentPath: "/api/attachments/att-1/content", originalFilename: "notes.pdf" }));
vi.mock("@/api/planningCanvases", () => ({ planningCanvasesApi: { sendChat: (...a: unknown[]) => sendChat(...a), readActions: async () => ({ actions: [{ tool: "t", name: "T", description: null, application: null }] }) } }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: vi.fn(async () => []), listComments: vi.fn(async () => []), uploadAttachment: (...a: unknown[]) => uploadAttachment(...a) } }));
vi.mock("@/api/assets", () => ({ assetsApi: { uploadImage: (...a: unknown[]) => uploadImage(...a) } }));
vi.mock("@/api/planning-canvas-sidekicks", () => ({
  planningCanvasSidekicksApi: {
    list: async () => ({ sidekicks: [{ id: "planner", builtIn: true, name: "Planner", icon: "compass", instruction: "plan", defaultFormat: "timeline", createdAt: null, updatedAt: null }] }),
  },
}));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: async () => ({ source: "session", isInstanceAdmin: false, memberships: [] }) } }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: () => new Promise(() => {}) } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { liveRunsForIssue: vi.fn(async () => []), cancel: vi.fn(async () => null) } }));
vi.mock("@/components/planning-canvas/panels/sharing/useSessionUserId", () => ({ useSessionUserId: () => "u1" }));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));
vi.mock("@/components/MarkdownEditor", async () => {
  const React = await import("react");
  const MarkdownEditor = React.forwardRef(
    (
      {
        value,
        onChange,
        placeholder,
        readOnly,
      }: { value: string; onChange: (v: string) => void; placeholder?: string; readOnly?: boolean },
      ref: React.ForwardedRef<{ focus: () => void; clear: () => void; getMarkdown: () => string }>,
    ) => {
      const taRef = React.useRef<HTMLTextAreaElement>(null);
      React.useImperativeHandle(ref, () => ({
        focus: () => taRef.current?.focus(),
        clear: () => onChange(""),
        getMarkdown: () => value,
      }));
      return (
        <textarea
          ref={taRef}
          aria-label="Message"
          value={value}
          disabled={readOnly}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    },
  );
  return { MarkdownEditor };
});

import { ChatPanel } from "./ChatPanel";
import { pickSearchableOption, stubSearchableSelectDom } from "@/test-utils/searchable-select";

const agents = [{ id: "a1", name: "Ada", status: "idle" }];
const nodeById = new Map([
  ["n1", { id: "n1", kind: "sticky", title: "Secret sticky text" }],
  ["n2", { id: "n2", kind: "sticky", title: "Second" }],
  ["f1", { id: "f1", kind: "frame", title: "Frame one" }],
  ["m1", { id: "m1", kind: "markdown", title: "Doc one" }],
]);
function controller(memberAccess: string, chatAsk: unknown = null, selectedNodeIds: string[] = []): CanvasController {
  return {
    selectedNodeIds,
    uploadFiles,
    filesUploading: false,
    selectedCompanyId: "c1",
    agents,
    nodeById,
    opStore: { typedMeta: new Map([["m1", { kind: "markdown", data: { markdown: "x" } }]]) },
    chatAsk,
    activeBoard: { id: "b1", scope: "project", memberAccess },
  } as unknown as CanvasController;
}

let root: Root; let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sendChat.mockReset();
  uploadFiles.mockReset();
  stubSearchableSelectDom();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function mount(access: string, chatAsk: unknown = null, selected: string[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><ChatPanel c={controller(access, chatAsk, selected)} /></QueryClientProvider>);
  });
  const openBtn = container.querySelector('[data-testid="canvas-chat-open"]') as HTMLElement | null;
  if (openBtn) await act(async () => { openBtn.click(); });
}
async function pickAndType(text: string) {
  await pickSearchableOption(container, "Agent", "Ada");
  const ta = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, text);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const sendButton = () => container.querySelector('[data-testid="task-chat-composer-send"]') as HTMLButtonElement;

describe("ChatPanel", () => {
  it("gives edit access a composer and view access a read-only panel", async () => {
    await mount("edit");
    expect(container.querySelector("textarea")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount("view");
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector('[data-testid="canvas-chat-readonly"]')).not.toBeNull();
  });

  it("shows the connector picker to editors with an agent picked, not to viewers", async () => {
    await mount("edit");
    expect(container.querySelector('[data-testid="canvas-connector-picker"]')).toBeNull();
    await pickAndType("");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(container.querySelector('[data-testid="canvas-connector-picker"]')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount("view");
    expect(container.querySelector('[data-testid="canvas-connector-picker"]')).toBeNull();
  });

  it("hides the connector picker once chat is switched off", async () => {
    sendChat.mockRejectedValue(new ApiError("off", 403, {}, { code: "canvas_chat_disabled" }));
    await mount("edit");
    await pickAndType("hello");
    expect(container.querySelector('[data-testid="canvas-connector-picker"]')).not.toBeNull();
    await act(async () => { sendButton().click(); });
    expect(container.querySelector('[data-testid="canvas-connector-picker"]')).toBeNull();
  });

  it("sends one sidekickId with the message, and none when no sidekick is picked", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1" });
    await mount("edit");
    await pickAndType("first");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { sendButton().click(); });
    expect(sendChat.mock.calls[0]![2]).not.toHaveProperty("sidekickId");
    const select = container.querySelector('select[aria-label="Sidekick"]') as HTMLSelectElement;
    await act(async () => { select.value = "planner"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    const ta = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "second");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { sendButton().click(); });
    expect(sendChat).toHaveBeenCalledTimes(2);
    expect(sendChat.mock.calls[1]![2]).toMatchObject({ sidekickId: "planner", body: "Format: timeline\n\nsecond" });
  });

  const chip = (label: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label) as HTMLButtonElement;
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  it("a format chip prefixes the message, once, and is toggled off by a second click", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1" });
    await mount("edit");
    await pickAndType("map the launch");
    await settle();
    await act(async () => { chip("diagram").click(); });
    expect(chip("diagram").getAttribute("aria-pressed")).toBe("true");
    expect(sendChat).not.toHaveBeenCalled();
    await act(async () => { sendButton().click(); });
    expect(sendChat).toHaveBeenCalledTimes(1);
    expect(sendChat.mock.calls[0]![2].body).toBe("Format: diagram\n\nmap the launch");
    await act(async () => { chip("table").click(); });
    await act(async () => { chip("table").click(); });
    expect(chip("table").getAttribute("aria-pressed")).toBe("false");
  });

  it("Cluster and Summarise send a fixed instruction with the sticky keys, one message each click", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1" });
    await mount("edit", null, ["n1", "n2", "f1"]);
    await pickAndType("");
    await settle();
    await act(async () => { chip("Cluster").click(); chip("Cluster").click(); });
    expect(sendChat).toHaveBeenCalledTimes(1);
    const payload = sendChat.mock.calls[0]![2];
    expect(payload.body).toContain("Cluster the selected stickies");
    expect(payload.context).toEqual({ itemKeys: ["n1", "n2"] });
    expect(JSON.stringify(payload)).not.toContain("Secret sticky text");
  });

  it("doc actions send one message each: rewrite, translate to Afrikaans, board to doc", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1" });
    await mount("edit", null, ["m1", "n1"]);
    await pickAndType("");
    await settle();
    await act(async () => { chip("Rewrite").click(); chip("Rewrite").click(); });
    expect(sendChat).toHaveBeenCalledTimes(1);
    expect(sendChat.mock.calls[0]![2].body).toContain("Rewrite the selected markdown");
    expect(sendChat.mock.calls[0]![2].context).toEqual({ itemKeys: ["m1"] });
    const tr = container.querySelector('select[aria-label="Translate"]') as HTMLSelectElement;
    await act(async () => { tr.value = "Afrikaans"; tr.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(sendChat).toHaveBeenCalledTimes(2);
    expect(sendChat.mock.calls[1]![2].body).toContain("Translate the selected markdown nodes to Afrikaans");
    await act(async () => { chip("Board to doc").click(); });
    expect(sendChat).toHaveBeenCalledTimes(3);
    expect(sendChat.mock.calls[2]![2].body).toContain("one markdown node");
  });

  it("rewrite is off without a markdown selection; view access gets no doc actions", async () => {
    await mount("edit", null, ["n1"]);
    await pickAndType("");
    await settle();
    expect(chip("Rewrite").disabled).toBe(true);
    act(() => root.unmount());
    root = createRoot(container);
    await mount("view");
    expect(container.querySelector('[data-testid="canvas-doc-actions"]')).toBeNull();
  });

  it("an upload adds the file key as a context chip and shows a refusal", async () => {
    await mount("edit");
    await pickAndType("");
    uploadFiles.mockResolvedValueOnce({ keys: [], refusals: ["big.pdf: This file is over 10 MB."] });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "big.pdf", { type: "application/pdf" });
    await act(async () => { Object.defineProperty(input, "files", { value: [file], configurable: true }); input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(container.querySelector('[data-testid="canvas-chat-upload-error"]')?.textContent).toContain("over 10 MB");
    expect(sendChat).not.toHaveBeenCalled();
  });

  // The composer's own file input follows the "Upload a document" one in the header.
  const pickInComposer = (file: File) =>
    act(async () => {
      const input = [...container.querySelectorAll<HTMLInputElement>('input[type="file"]')].at(-1)!;
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

  it("in a new chat, a PDF picked in the composer goes on the board as a context chip", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1", threadIdentifier: "PAR-1", commentId: "m1", thread: "created", repeat: false });
    await mount("edit");
    await pickAndType("read this");
    await settle();
    uploadFiles.mockResolvedValueOnce({ keys: ["n1"], refusals: [] });
    await pickInComposer(new File(["x"], "deed.pdf", { type: "application/pdf" }));
    expect(uploadFiles).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("cannot be attached");
    expect(container.querySelectorAll('[data-testid="canvas-chat-chip"]')).toHaveLength(1);
    await act(async () => { sendButton().click(); });
    expect(sendChat.mock.calls[0]![2].context).toEqual({ itemKeys: ["n1"] });
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it("in a new chat, a refused file says why in the composer", async () => {
    await mount("edit");
    await pickAndType("");
    await settle();
    uploadFiles.mockResolvedValueOnce({ keys: [], refusals: ["big.pdf: This file is over 10 MB."] });
    await pickInComposer(new File(["x"], "big.pdf", { type: "application/pdf" }));
    expect(container.textContent).toContain("over 10 MB");
    expect(container.querySelectorAll('[data-testid="canvas-chat-chip"]')).toHaveLength(0);
  });

  it("with chat off the chips are inert and nothing is sent", async () => {
    sendChat.mockRejectedValue(new ApiError("off", 403, {}, { code: "canvas_chat_disabled" }));
    await mount("edit", null, ["n1", "n2"]);
    await pickAndType("hello");
    await act(async () => { sendButton().click(); });
    expect(chip("diagram").disabled).toBe(true);
    expect(chip("Cluster").disabled).toBe(true);
    sendChat.mockClear();
    await act(async () => { chip("Cluster").click(); });
    expect(sendChat).not.toHaveBeenCalled();
  });

  it("comment access is read-only too", async () => {
    await mount("comment");
    expect(container.querySelector("textarea")).toBeNull();
  });

  it("says chat is off after the switch refusal and sends nothing more", async () => {
    sendChat.mockRejectedValue(new ApiError("off", 403, {}, { code: "canvas_chat_disabled" }));
    await mount("edit");
    await pickAndType("hello");
    await act(async () => { sendButton().click(); });
    expect(container.querySelector('[data-testid="canvas-chat-off"]')?.textContent).toContain("switched off");
    expect(container.querySelector("textarea")!.disabled).toBe(true);
    expect(sendChat).toHaveBeenCalledTimes(1);
  });

  it("shows a rate-limit refusal as a message and keeps the draft", async () => {
    sendChat.mockRejectedValue(new ApiError("slow", 429, {}, { code: "canvas_chat_rate_limited" }));
    await mount("edit");
    await pickAndType("hello");
    await act(async () => { sendButton().click(); });
    expect(container.querySelector('[data-testid="canvas-chat-notice"]')?.textContent).toContain("Wait a little");
    expect(container.querySelector("textarea")!.value).toBe("hello");
  });

  // A3 (PAR-15441): the precheck refusals say why and what to do; nothing was sent, so the draft stays.
  it.each([
    ["canvas_agent_no_access", "cannot open this board", "share the board under Share"],
    ["canvas_agent_read_only", "can only read this board", "Give it edit access under Share"],
    ["canvas_agent_access_revoked", "You removed this agent's access", "Allow again"],
  ])("shows the %s refusal with its next step and keeps the draft", async (code, reason, nextStep) => {
    sendChat.mockRejectedValue(new ApiError("refused", 403, {}, { code }));
    await mount("edit");
    await pickAndType("hello");
    await act(async () => { sendButton().click(); });
    const notice = container.querySelector('[data-testid="canvas-chat-notice"]')?.textContent ?? "";
    expect(notice).toContain(reason);
    expect(notice).toContain(nextStep);
    expect(notice).toMatch(/nothing was sent/i);
    expect(container.querySelector("textarea")!.value).toBe("hello");
    expect(container.querySelector("textarea")!.disabled).toBe(false);
  });

  it("sends one clientRequestId for a double click and reuses it on retry", async () => {
    let release!: () => void;
    sendChat.mockImplementationOnce(() => new Promise((_, rej) => { release = () => rej(new ApiError("x", 500, {})); }));
    sendChat.mockResolvedValueOnce({ threadIssueId: "t1", threadIdentifier: "PAR-1", commentId: "m1", thread: "created", repeat: false });
    await mount("edit");
    await pickAndType("hello");
    await act(async () => { sendButton().click(); sendButton().click(); });
    expect(sendChat).toHaveBeenCalledTimes(1);
    const first = sendChat.mock.calls[0]![2].clientRequestId;
    expect(first).toBeTruthy();
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); });
    expect(container.querySelector("textarea")!.value).toBe("hello");
    expect(sendButton().disabled).toBe(false);
    await act(async () => { sendButton().click(); });
    expect(sendChat).toHaveBeenCalledTimes(2);
    expect(sendChat.mock.calls[1]![2].clientRequestId).toBe(first);
  });

  it("shows selected nodes as chips, removing one drops its key, and the payload has keys only", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1", threadIdentifier: "PAR-1", commentId: "m1", thread: "created", repeat: false });
    await mount("edit", { itemKeys: ["n1", "n2"], seq: 1 });
    expect(container.querySelectorAll('[data-testid="canvas-chat-chip"]')).toHaveLength(2);
    await act(async () => { (container.querySelector('button[aria-label="Remove Second"]') as HTMLElement).click(); });
    expect(container.querySelectorAll('[data-testid="canvas-chat-chip"]')).toHaveLength(1);
    await pickAndType("what is this?");
    await act(async () => { sendButton().click(); });
    const payload = sendChat.mock.calls[0]![2];
    expect(payload.context).toEqual({ itemKeys: ["n1"] });
    expect(JSON.stringify(payload)).not.toContain("Secret sticky text");
  });

  it("a frame ask sends frameKey", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1", threadIdentifier: "PAR-1", commentId: "m1", thread: "created", repeat: false });
    await mount("edit", { itemKeys: [], frameKey: "f1", seq: 1 });
    expect(container.querySelector('[data-testid="canvas-chat-chip"]')?.textContent).toContain("Frame: Frame one");
    await pickAndType("summarise");
    await act(async () => { sendButton().click(); });
    expect(sendChat.mock.calls[0]![2].context).toEqual({ itemKeys: [], frameKey: "f1" });
  });

  it("sends no context when there are no chips", async () => {
    sendChat.mockResolvedValue({ threadIssueId: "t1", threadIdentifier: "PAR-1", commentId: "m1", thread: "created", repeat: false });
    await mount("edit");
    await pickAndType("hi");
    await act(async () => { sendButton().click(); });
    expect(sendChat.mock.calls[0]![2].context).toBeUndefined();
  });

  it("mounts TaskChatComposer with upload menu and voice target attributes", async () => {
    await mount("edit");
    await pickAndType("hello");
    expect(container.querySelector('[data-testid="task-chat-composer-actions"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-add"]')).not.toBeNull();
    expect(container.querySelector('[data-pib-voice-agent-id="a1"]')).not.toBeNull();
  });

  it("highlights the current user's messages with a left color border and leaves agent replies unbordered", async () => {
    const { issuesApi } = await import("@/api/issues");
    vi.mocked(issuesApi.list).mockResolvedValueOnce([
      { id: "t1", originKind: "planning_canvas_chat", originId: "b1:chat", assigneeAgentId: "a1", createdByUserId: "u1", status: "todo" } as never,
    ]);
    vi.mocked(issuesApi.listComments).mockResolvedValueOnce([
      { id: "c-agent", authorAgentId: "a1", authorUserId: null, body: "Here is the update.", createdAt: new Date().toISOString() } as never,
      { id: "c-self", authorAgentId: null, authorUserId: "u1", body: "how are the posts coming along?", createdAt: new Date().toISOString() } as never,
    ]);
    await mount("edit");
    await pickSearchableOption(container, "Agent", "Ada");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const selfItem = container.querySelector('li[data-author-role="self"]');
    const agentItem = container.querySelector('li[data-author-role="agent"]');
    expect(selfItem).not.toBeNull();
    expect(agentItem).not.toBeNull();
    expect(selfItem!.className).toContain("border-l-2");
    expect(selfItem!.className).toContain("border-blue-500");
    expect(agentItem!.className).not.toContain("border-l-2");
  });
});
