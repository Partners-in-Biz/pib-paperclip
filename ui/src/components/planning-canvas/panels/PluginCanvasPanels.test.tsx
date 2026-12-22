// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginUiContribution } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import { _resetPluginModuleLoader, registerPluginReactComponent } from "@/plugins/slots";
import { PluginCanvasPanels } from "./PluginCanvasPanels";

const hex = (digits: string) => `#${digits}`;

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: { issuePrefix: "PAR" } }) }));

const contribution: PluginUiContribution = {
  pluginId: "fixture", pluginKey: "fixture.canvas", displayName: "Fixture", version: "1", uiEntryFile: "index.js",
  slots: [{ type: "canvasPanel", id: "panel", displayName: "Panel", exportName: "Panel" }],
  launchers: [],
};
const controller = {
  selectedCompanyId: "c1", selectedNodeIds: ["n1", "n2"], opStore: { catchUp: vi.fn() },
  activeBoard: { id: "b1", scope: "project", projectId: "p1", memberAccess: "view" },
};
let root: Root; let container: HTMLDivElement; let client: QueryClient;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  vi.stubGlobal("__paperclipPluginBridge__", {});
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); client.clear(); _resetPluginModuleLoader(); vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(
    <QueryClientProvider client={client}><MemoryRouter><PluginCanvasPanels c={controller as never} /></MemoryRouter></QueryClientProvider>,
  ));
}

it("mounts a canvasPanel slot with the board props, without an iframe", async () => {
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [contribution]);
  registerPluginReactComponent("fixture.canvas", "Panel", (p: Record<string, unknown>) => (
    <span data-testid="panel">{`${p.boardId}|${p.accessLevel}|${p.boardProjectId}|${(p.selection as string[]).join(",")}|${typeof p.applyOps}`}</span>
  ));
  await render();
  expect(container.querySelector('[data-testid="panel"]')?.textContent).toBe("b1|view|p1|n1,n2|function");
  expect(container.querySelector("iframe")).toBeNull();
});

it("gives a panel slot the company prefix", async () => {
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [contribution]);
  registerPluginReactComponent("fixture.canvas", "Panel", (p: Record<string, unknown>) => (
    <span data-testid="panel">{(p.context as { companyPrefix: string }).companyPrefix}</span>
  ));
  await render();
  expect(container.querySelector('[data-testid="panel"]')?.textContent).toBe("PAR");
});

it("renders nothing without a canvasPanel slot", async () => {
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [{ ...contribution, slots: [] }]);
  await render();
  expect(container.innerHTML).toBe("");
});

it("offers a Library sheet toggle for phones", async () => {
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [contribution]);
  registerPluginReactComponent("fixture.canvas", "Panel", () => <span data-testid="panel">x</span>);
  await render();
  const open = container.querySelector<HTMLButtonElement>('[data-testid="canvas-plugin-panels-open"]');
  expect(open).not.toBeNull();
  expect(container.querySelector('[data-testid="canvas-plugin-panels"]')?.className).toContain("max-md:hidden");
  await act(async () => open!.click());
  expect(container.querySelector('[data-testid="canvas-plugin-panels-open"]')).toBeNull();
  expect(container.querySelector('[data-testid="canvas-plugin-panels"]')?.className).not.toContain("max-md:hidden");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close plugin panels"]')!.click());
  expect(container.querySelector('[data-testid="canvas-plugin-panels-open"]')).not.toBeNull();
});

it("collapses and expands the side panel on desktop/tablet and persists the choice", async () => {
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [contribution]);
  registerPluginReactComponent("fixture.canvas", "Panel", () => <span data-testid="panel">x</span>);
  await render();

  const aside = () => container.querySelector('[data-testid="canvas-plugin-panels"]');
  expect(aside()?.classList.contains("md:hidden")).toBe(false);
  expect(container.querySelector('[data-testid="canvas-plugin-panels-expand"]')).toBeNull();

  const collapseBtn = container.querySelector<HTMLButtonElement>('[data-testid="canvas-plugin-panels-collapse"]');
  expect(collapseBtn).not.toBeNull();
  await act(async () => collapseBtn!.click());

  expect(aside()?.classList.contains("md:hidden")).toBe(true);
  expect(localStorage.getItem("paperclip.canvas.pluginPanelsCollapsed")).toBe("1");
  const expandBtn = container.querySelector<HTMLButtonElement>('[data-testid="canvas-plugin-panels-expand"]');
  expect(expandBtn).not.toBeNull();
  expect(expandBtn?.textContent).toContain("Panel");

  await act(async () => expandBtn!.click());
  expect(aside()?.classList.contains("md:hidden")).toBe(false);
  expect(localStorage.getItem("paperclip.canvas.pluginPanelsCollapsed")).toBe("0");
});

// PAR-21340 (Q-11): setBoardTheme only at edit level AND for a plugin that declares canvas.theme.write.
const themed = (capabilities: string[]): PluginUiContribution => ({ ...contribution, capabilities });
const editController = { ...controller, activeBoard: { id: "b1", scope: "project", projectId: "p1", memberAccess: "edit" } };

async function renderWith(c: unknown) {
  await act(async () => root.render(
    <QueryClientProvider client={client}><MemoryRouter><PluginCanvasPanels c={c as never} /></MemoryRouter></QueryClientProvider>,
  ));
}
function probe() {
  registerPluginReactComponent("fixture.canvas", "Panel", (p: Record<string, unknown>) => (
    <button data-testid="panel" data-theme-prop={typeof p.setBoardTheme} onClick={() => void (p.setBoardTheme as ((t: unknown) => Promise<void>) | undefined)?.({ colors: { blue: hex("112233") } })} />
  ));
}

it("passes setBoardTheme at edit level to a plugin that declares canvas.theme.write", async () => {
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [themed(["ui.sidebar.register", "canvas.theme.write"])]);
  probe();
  await renderWith(editController);
  expect(container.querySelector('[data-testid="panel"]')?.getAttribute("data-theme-prop")).toBe("function");
});

it("leaves setBoardTheme undefined below edit, and for a plugin without the capability", async () => {
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [themed(["canvas.theme.write"])]);
  probe();
  await renderWith(controller);
  expect(container.querySelector('[data-testid="panel"]')?.getAttribute("data-theme-prop")).toBe("undefined");
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [themed(["ui.sidebar.register"])]);
  await renderWith(editController);
  expect(container.querySelector('[data-testid="panel"]')?.getAttribute("data-theme-prop")).toBe("undefined");
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [contribution]);
  await renderWith(editController);
  expect(container.querySelector('[data-testid="panel"]')?.getAttribute("data-theme-prop")).toBe("undefined");
});

it("a setBoardTheme call PUTs the theme for the host's board with the plugin as source", async () => {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith("/theme")
      ? Promise.resolve(new Response(JSON.stringify({ theme: { colors: { blue: hex("112233") } }, palette: null }), { status: 200, headers: { "Content-Type": "application/json" } }))
      : new Promise<Response>(() => {}),
  );
  vi.stubGlobal("fetch", fetchMock);
  client.setQueryData(queryKeys.plugins.uiContributionsFor("c1"), [themed(["canvas.theme.write"])]);
  probe();
  await renderWith(editController);
  await act(async () => { (container.querySelector('[data-testid="panel"]') as HTMLButtonElement).click(); });
  const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/theme"))!;
  expect(String(call[0])).toBe("/api/companies/c1/planning-canvases/b1/theme");
  expect(call[1]?.method).toBe("PUT");
  expect(new Headers(call[1]?.headers).get("x-canvas-theme-source")).toBe("plugin:fixture.canvas");
  expect(JSON.parse(String(call[1]?.body))).toEqual({ colors: { blue: hex("112233") } });
});
