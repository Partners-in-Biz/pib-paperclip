// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedProjectDetail } from "./SharedProjectDetail";

vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock("@/lib/router", async () => {
  const router = await import("react-router-dom");
  return { ...router, Link: ({ children, to }: { children?: React.ReactNode; to: string }) => <a href={to}>{children}</a> };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/api/companies/company-1/shared-projects/s1";
const LONG = "Very-long-unbroken-title-".repeat(12);
const task = (id: string, over: Record<string, unknown> = {}) => ({
  id, identifier: `HOST-${id}`, title: LONG, description: "See ![shot](https://evil.example/x.png) and <img src=\"https://evil.example/y.png\">",
  status: "in_progress", priority: "high", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
  completedAt: null, author: { kind: "host" }, ...over,
});

let calls: string[];
let posts: Array<{ url: string; body: Record<string, unknown> }>;
let missing = false;
let role = "viewer";
let postStatus = 201;
let requests: unknown[] = [];
function stubFetch() {
  calls = []; posts = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ error: postStatus === 422 ? "Validation" : "Too many comments and task proposals on this shared project in the last hour" }),
        { status: postStatus, headers: { "content-type": "application/json" } });
    }
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (missing) return json({ error: "Shared project not found" }, 404);
    if (url === BASE) return json({ shareId: "s1", name: LONG, description: null, status: "in_progress", sharedFromCompanyName: "Host Co", partnerRole: role });
    if (url === `${BASE}/issues`) return json({ items: [task("t1"), task("t2")], nextCursor: null });
    if (url.endsWith("/task-requests")) return json(requests);
    if (url.endsWith("/comments")) return json([{ id: "c1", body: "Hi ![x](https://evil.example/z.png)", createdAt: "2026-12-02T00:00:00Z", author: { kind: "host", displayName: "Host person" } }]);
    return json({ error: "unexpected" }, 500);
  }));
}

let root: ReturnType<typeof createRoot>;
let container: HTMLElement;
async function mount(initial = "/projects/shared/s1") {
  const client = new QueryClient();
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[initial]}>
          <Routes><Route path="/projects/shared/:shareId" element={<SharedProjectDetail />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe("SharedProjectDetail", () => {
  beforeEach(() => { missing = false; role = "viewer"; postStatus = 201; requests = []; stubFetch(); container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  it("lists shared tasks and replaces embedded images with a placeholder", async () => {
    await mount();
    expect(container.querySelectorAll("[data-testid='shared-project-detail']").length).toBe(1);
    expect(container.textContent).toContain("Shared by Host Co");
    expect(container.textContent).toContain("HOST-t1");
    const row = [...container.querySelectorAll<HTMLElement>("div.cursor-pointer")][0];
    expect(row).toBeTruthy();
    await act(async () => { row.click(); });
    expect(container.querySelector("[data-testid='shared-task-view']")).not.toBeNull();
  });

  it("opens a task with shared comments, no <img>, and only /shared-projects/ requests over the visit", async () => {
    await mount("/projects/shared/s1?task=t1");
    expect(container.querySelector("[data-testid='shared-task-view']")).not.toBeNull();
    expect(container.textContent).toContain("Host person");
    expect(container.querySelectorAll("[data-testid='shared-image-placeholder']").length).toBe(3);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("evil.example");
    expect(calls.length).toBeGreaterThan(0);
    for (const url of calls) expect(url).toMatch(/^\/api\/companies\/company-1\/shared-projects\/s1(\/|$)/);
  });

  it("shows the unavailable message on a 404", async () => {
    missing = true;
    await mount();
    expect(container.textContent).toContain("This shared project is no longer available");
  });

  it("refetches when the tab regains focus", async () => {
    await mount();
    const before = calls.length;
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(calls.length).toBeGreaterThan(before);
  });

  it("refetches on a short interval and never imports ProjectDetail or IssueDetail", async () => {
    const { default: src } = await import("./SharedProjectDetail.tsx?raw");
    expect(src).toMatch(/refetchInterval: REFRESH_MS/);
    expect(src).not.toMatch(/from "[^"]*\/(ProjectDetail|IssueDetail)"/);
  });

  const type = async (el: Element, value: string) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const submit = async (form: Element) => {
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };

  it("viewer: comment composer on a task, no Propose a task", async () => {
    await mount("/projects/shared/s1?task=t1");
    const form = container.querySelector("[data-testid='partner-comment-composer']")!;
    expect(form).not.toBeNull();
    await type(form.querySelector("textarea")!, "Looks good");
    await submit(form);
    expect(posts).toEqual([{ url: `${BASE}/issues/t1/comments`, body: { body: "Looks good" } }]);
    expect((form.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
    await mount();
    expect(container.querySelector("[data-testid='partner-propose-task']")).toBeNull();
    expect(container.textContent).not.toContain("Propose a task");
  });

  it("422 and 429 are shown plainly and the comment text is kept", async () => {
    await mount("/projects/shared/s1?task=t1");
    const form = container.querySelector("[data-testid='partner-comment-composer']")!;
    await type(form.querySelector("textarea")!, "keep me");
    postStatus = 422;
    await submit(form);
    expect(form.textContent).toContain("characters we cannot accept");
    expect((form.querySelector("textarea") as HTMLTextAreaElement).value).toBe("keep me");
    postStatus = 429;
    await submit(form);
    expect(form.textContent).toContain("in the last hour");
    expect((form.querySelector("textarea") as HTMLTextAreaElement).value).toBe("keep me");
  });

  it("collaborator: proposes a task, sees own proposals and a link once accepted", async () => {
    role = "collaborator";
    requests = [
      { id: "r1", title: "Pending idea", description: null, priority: "low", status: "pending", createdAt: "2026-12-02T00:00:00Z", decidedAt: null, acceptedIssueId: null, authorDisplayName: "Me" },
      { id: "r2", title: "Done idea", description: null, priority: "high", status: "accepted", createdAt: "2026-12-02T00:00:00Z", decidedAt: "2026-12-03T00:00:00Z", acceptedIssueId: "t2", authorDisplayName: "Me" },
    ];
    await mount();
    const form = container.querySelector("[data-testid='partner-propose-task']")!;
    expect(form.textContent).toContain("becomes a task only when the host accepts it");
    expect(container.textContent).toContain("Pending idea");
    const links = [...container.querySelectorAll("a")].filter((a) => a.textContent === "Open the task");
    expect(links.length).toBe(1);
    expect(links[0].getAttribute("href")).toBe("?task=t2");
    await type(form.querySelector("input")!, "New idea");
    postStatus = 422;
    await submit(form);
    expect((form.querySelector("input") as HTMLInputElement).value).toBe("New idea");
    expect(form.textContent).toContain("characters we cannot accept");
    expect(posts[0]).toEqual({ url: `${BASE}/issues`, body: { title: "New idea", priority: "medium" } });
    for (const url of calls) expect(url).toMatch(/^\/api\/companies\/company-1\/shared-projects\/s1(\/|$)/);
  });
});
