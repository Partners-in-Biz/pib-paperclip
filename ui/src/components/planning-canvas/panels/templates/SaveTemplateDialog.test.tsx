// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentBoardAccess = vi.fn();
const saveFromBoard = vi.fn();
const list = vi.fn();
const createBoard = vi.fn();
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: () => getCurrentBoardAccess() } }));
vi.mock("@/api/planning-canvas-templates", () => ({
  planningCanvasTemplatesApi: {
    saveFromBoard: (...a: unknown[]) => saveFromBoard(...a),
    list: (...a: unknown[]) => list(...a),
    createBoard: (...a: unknown[]) => createBoard(...a),
  },
}));

import { SaveTemplateDialog, parseTemplateTags } from "./SaveTemplateDialog";
import { TemplateStarter } from "./TemplateStarter";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  [getCurrentBoardAccess, saveFromBoard, list, createBoard].forEach((m) => m.mockReset());
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const access = (role: string) => ({ source: "session", isInstanceAdmin: false, memberships: [{ companyId: "c1", status: "active", membershipRole: role }] });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function mount(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>));
  await flush();
}
const dialog = (over: Partial<React.ComponentProps<typeof SaveTemplateDialog>> = {}) => (
  <SaveTemplateDialog open onOpenChange={vi.fn()} companyId="c1" boardId="b1" boardTitle="Plan" boardScope="personal" frame={null} onSaved={vi.fn()} {...over} />
);
const scopeOptions = () => [...document.body.querySelectorAll<HTMLElement>('[aria-label="Template scope"] [role="radio"]')].map((o) => o.textContent);

describe("SaveTemplateDialog", () => {
  it("shows the company scope to an admin", async () => {
    getCurrentBoardAccess.mockResolvedValue(access("admin"));
    await mount(dialog());
    expect(scopeOptions()).toEqual(["Only me", "Everyone in the company"]);
  });

  it("hides the company scope from a member", async () => {
    getCurrentBoardAccess.mockResolvedValue(access("member"));
    await mount(dialog());
    expect(scopeOptions()).toEqual(["Only me"]);
  });

  it("hides the company scope on a project board, even for an admin", async () => {
    getCurrentBoardAccess.mockResolvedValue(access("owner"));
    await mount(dialog({ boardScope: "project" }));
    expect(scopeOptions()).toEqual(["Only me"]);
  });

  it("saves a frame with its key, tags and scope", async () => {
    getCurrentBoardAccess.mockResolvedValue(access("admin"));
    saveFromBoard.mockResolvedValue({ name: "Frame A" });
    const onSaved = vi.fn();
    await mount(dialog({ frame: { key: "f1", title: "Frame A" }, onSaved }));
    await act(async () => {
      [...document.body.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === "Everyone in the company")!.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(saveFromBoard).toHaveBeenCalledWith("c1", "b1", { scope: "company", name: "Frame A", description: "", tags: [], frameKey: "f1" });
    expect(onSaved).toHaveBeenCalledWith("Frame A");
  });

  it("shows a server refusal as a message", async () => {
    getCurrentBoardAccess.mockResolvedValue(access("member"));
    saveFromBoard.mockRejectedValue(new Error("Only a company owner or admin can write a company template"));
    await mount(dialog());
    await act(async () => {
      document.body.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Only a company owner or admin");
  });

  it("parses tags: trims, dedupes, drops empties", () => {
    expect(parseTemplateTags(" a, b ,,a")).toEqual(["a", "b"]);
  });
});

describe("TemplateStarter", () => {
  it("lists templates and creates a board from the chosen one", async () => {
    list.mockResolvedValue({ templates: [{ id: "t1", name: "Retro", scope: "company" }] });
    createBoard.mockResolvedValue({ board: { id: "nb" }, replayed: false });
    const onCreated = vi.fn();
    await mount(<TemplateStarter companyId="c1" open onCreated={onCreated} />);
    const btn = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("New board from template"))!;
    await act(async () => btn.click());
    await flush();
    expect(createBoard).toHaveBeenCalledWith("c1", expect.objectContaining({ templateId: "t1" }));
    expect(onCreated).toHaveBeenCalledWith({ id: "nb" }, false);
  });

  it("shows a server refusal as a message", async () => {
    list.mockResolvedValue({ templates: [{ id: "t1", name: "Retro", scope: "personal" }] });
    createBoard.mockRejectedValue(new Error("Template not found"));
    await mount(<TemplateStarter companyId="c1" open onCreated={vi.fn()} />);
    const btn = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("New board from template"))!;
    await act(async () => btn.click());
    await flush();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Template not found");
  });
});
