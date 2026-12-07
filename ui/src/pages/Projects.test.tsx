// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Project } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../context/ToastContext";
import { Projects } from "./Projects";

const mockProjectsApi = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
}));

const mockResourceMembershipsApi = vi.hoisted(() => ({
  listMine: vi.fn(),
  updateProject: vi.fn(),
}));

const mockSession = vi.hoisted(() => ({ restrictions: [] as unknown[] }));
const mockOpenNewProject = vi.hoisted(() => vi.fn());
const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children?: ReactNode; to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewProject: mockOpenNewProject }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("../api/auth", () => ({
  authApi: { getSession: async () => ({ session: { id: "s", userId: "u" }, user: null, memberRestrictions: mockSession.restrictions }) },
}));

const mockSharedProjectsApi = vi.hoisted(() => ({ list: vi.fn(async () => [] as unknown[]) }));

vi.mock("../api/sharedProjects", () => ({
  sharedProjectsApi: mockSharedProjectsApi,
}));

vi.mock("../api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: async () => ({
      source: "session",
      isInstanceAdmin: false,
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "admin" }],
    }),
  },
}));

vi.mock("../api/projects", () => ({
  projectsApi: mockProjectsApi,
}));

vi.mock("../api/resourceMemberships", () => ({
  resourceMembershipsApi: mockResourceMembershipsApi,
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (!globalThis.PointerEvent) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).PointerEvent = MouseEvent;
}

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

function makeProject(overrides: Partial<Project>): Project {
  return {
    id: "project-a",
    companyId: "company-1",
    urlKey: "alpha",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Alpha",
    description: null,
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: "#ef4444",
    icon: null,
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/tmp/project-a",
      effectiveLocalFolder: "/tmp/project-a",
      origin: "local_folder",
    },
    workspaces: [],
    primaryWorkspace: null,
    managedByPlugin: null,
    archivedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("Projects", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null;
  let queryClient: QueryClient;

  beforeEach(() => {
    mockSession.restrictions = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = null;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    mockProjectsApi.list.mockResolvedValue([
      makeProject({
        id: "project-c",
        urlKey: "charlie",
        name: "Charlie",
        updatedAt: new Date("2026-01-10T00:00:00Z"),
      }),
      makeProject({
        id: "project-b",
        urlKey: "bravo",
        name: "Bravo",
        updatedAt: new Date("2026-01-05T00:00:00Z"),
      }),
      makeProject({
        id: "project-a",
        urlKey: "alpha",
        name: "Alpha",
        description: "First project",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      }),
      makeProject({
        id: "project-z",
        urlKey: "zulu",
        name: "Zulu",
        archivedAt: new Date("2026-01-20T00:00:00Z"),
      }),
    ]);
    mockProjectsApi.update.mockResolvedValue(makeProject({ id: "project-z", urlKey: "zulu", name: "Zulu" }));
    mockResourceMembershipsApi.listMine.mockResolvedValue({
      projectMemberships: { "project-b": "left" },
      agentMemberships: {},
      updatedAt: null,
    });
    mockResourceMembershipsApi.updateProject.mockResolvedValue({
      resourceType: "project",
      resourceId: "project-b",
      state: "joined",
      updatedAt: new Date("2026-01-05T00:00:00Z"),
    });
  });

  afterEach(async () => {
    const currentRoot = root;
    if (currentRoot) {
      await act(async () => {
        currentRoot.unmount();
      });
    }
    queryClient.clear();
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  async function renderProjects() {
    const currentRoot = createRoot(container);
    root = currentRoot;

    await act(async () => {
      currentRoot.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <Projects />
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();
    await flushReact();
  }

  async function openSortMenu() {
    const trigger = container.querySelector<HTMLButtonElement>('button[title="Sort"]');
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();
  }

  async function chooseSortField(label: string) {
    const item = Array.from(document.body.querySelectorAll("button"))
      .find((element) => element.textContent?.includes(label));
    expect(item).toBeTruthy();

    await act(async () => {
      item?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();
  }

  it("R under enforce: no memberships request, no join, leave or star control (AC-G10, PAR-13477)", async () => {
    mockSession.restrictions = [{ companyId: "company-1", restricted: true, mode: "enforce" }];
    await renderProjects();
    expect(mockResourceMembershipsApi.listMine).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Alpha");
    expect(container.querySelector('button[aria-label^="Join "], button[aria-label^="Leave "], button[aria-label^="Star "], button[aria-label^="Unstar "]')).toBeNull();
  });

  it("renders the Shared with us section with pending and active shares, apart from the project list", async () => {
    mockSharedProjectsApi.list.mockResolvedValueOnce([
      { shareId: "s1", status: "pending", partnerRole: "viewer", projectName: "Pending Share", sharedFromCompanyName: "Host Co", invitedAt: "2026-12-01T00:00:00Z" },
      { shareId: "s2", status: "active", partnerRole: "collaborator", projectName: "Active Share", sharedFromCompanyName: "Host Co", invitedAt: "2026-12-01T00:00:00Z" },
    ]);
    await renderProjects();
    const section = container.querySelector("[data-testid=shared-with-us]");
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("Shared with us");
    expect(section?.textContent).toContain("Pending Share");
    expect(section?.textContent).toContain("Active Share");
    expect(mockProjectsApi.list).toHaveBeenCalledTimes(1);
  });

  it("the owner: memberships are requested and the join, leave and star controls show", async () => {
    await renderProjects();
    expect(mockResourceMembershipsApi.listMine).toHaveBeenCalledWith("company-1");
    expect(container.querySelector('button[aria-label="Join Bravo"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Leave Alpha"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Star Alpha"]')).not.toBeNull();
  });

  it("groups joined projects above left projects and defaults sorting by name", async () => {
    await renderProjects();

    const content = container.textContent ?? "";
    expect(container.querySelector('button[title="Sort"]')?.textContent).toContain("Sort: Name");
    expect(content.indexOf("My Projects")).toBeLessThan(content.indexOf("Alpha"));
    expect(content.indexOf("Alpha")).toBeLessThan(content.indexOf("Charlie"));
    expect(content.indexOf("Charlie")).toBeLessThan(content.indexOf("Other Projects"));
    expect(content.indexOf("Other Projects")).toBeLessThan(content.indexOf("Bravo"));
    expect(content).toContain("in progress");
  });

  it("searches projects and clears back to the grouped list", async () => {
    await renderProjects();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "charlie");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Charlie");
    expect(container.textContent).not.toContain("Alpha");
    expect(container.textContent).not.toContain("Bravo");
    await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!.click());
    expect(container.textContent).toContain("Alpha");
    expect(container.textContent).toContain("Bravo");
  });

  it("sorts grouped projects by the selected field", async () => {
    await renderProjects();
    await openSortMenu();
    await chooseSortField("Updated");

    const content = container.textContent ?? "";
    expect(content.indexOf("My Projects")).toBeLessThan(content.indexOf("Charlie"));
    expect(content.indexOf("Charlie")).toBeLessThan(content.indexOf("Alpha"));
    expect(content.indexOf("Alpha")).toBeLessThan(content.indexOf("Other Projects"));
  });

  it("keeps archived projects in a closed Archived section until it is opened", async () => {
    await renderProjects();

    expect(mockProjectsApi.list).toHaveBeenCalledWith("company-1", { includeArchived: true });
    const section = container.querySelector('[data-testid="archived-projects"]')!;
    expect(section.textContent).toContain("Archived");
    expect(section.textContent).toContain("1 project");
    expect(container.textContent).not.toContain("Zulu");

    const toggle = section.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(() => toggle.click());

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const content = container.textContent ?? "";
    expect(content.indexOf("Bravo")).toBeLessThan(content.indexOf("Zulu"));
    // Archived rows offer Unarchive only, never Join / Leave or a star.
    expect(section.querySelector('button[aria-label="Unarchive Zulu"]')).not.toBeNull();
    expect(section.querySelector('button[aria-label="Leave Zulu"]')).toBeNull();
  });

  it("shows a matching archived project while searching", async () => {
    await renderProjects();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "zulu");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(container.textContent).toContain("Zulu");
    expect(container.textContent).not.toContain("Alpha");
    expect(container.textContent).not.toContain("No projects match your search.");
  });

  it("unarchives a project from the Archived section", async () => {
    await renderProjects();
    const section = container.querySelector('[data-testid="archived-projects"]')!;
    await act(() => section.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());

    mockProjectsApi.list.mockResolvedValue([
      makeProject({ id: "project-z", urlKey: "zulu", name: "Zulu", archivedAt: null }),
    ]);
    await act(() => section.querySelector<HTMLButtonElement>('button[aria-label="Unarchive Zulu"]')!.click());
    await flushReact();
    await flushReact();

    expect(mockProjectsApi.update).toHaveBeenCalledWith("project-z", { archivedAt: null }, "company-1");
    expect(container.querySelector('[data-testid="archived-projects"]')).toBeNull();
    expect(container.textContent).toContain("My Projects");
    expect(container.textContent).toContain("Zulu");
  });

  it("reserves description line height for projects without descriptions", async () => {
    await renderProjects();

    const bravoLink = Array.from(container.querySelectorAll<HTMLAnchorElement>("a")).find((link) =>
      link.textContent?.includes("Bravo"),
    );
    const hiddenDescriptionLine = bravoLink?.querySelector("p[aria-hidden='true']");

    expect(hiddenDescriptionLine).not.toBeNull();
    expect(hiddenDescriptionLine?.className).toContain("min-h-4");
  });
});
