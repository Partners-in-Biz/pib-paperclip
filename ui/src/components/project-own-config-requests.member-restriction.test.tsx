// @vitest-environment jsdom

import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMBER_RESTRICTED_CODE, type Project, type ProjectWorkspace } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { createRouteClassifier } from "../../../server/src/services/member-restriction/route-table";
import { NewProjectForm } from "./NewProjectDialog";
import { ProjectProperties } from "./ProjectProperties";

// PAR-17397 stage 9 (rule PAR-12931): every request the project screens send for a restricted
// member over a whole visit is classed by the server's real route-table matcher as it happens;
// a request it does not class `open` is answered 403 `MEMBER_RESTRICTED` and fails the test.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = "company-1";
const classify = createRouteClassifier();
const sent: Array<{ request: string; klass: string }> = [];
let gitAuth: Record<string, unknown>;
let memberEnv: Record<string, unknown>;
let memberEnvPut: ((bindings: Record<string, unknown>) => Response | null) | null;

// The session read is the visit's shell, not a request of these components.
vi.mock("@/api/auth", () => ({ authApi: { getSession: async () => ({ session: { id: "s", userId: "user-1" }, user: { id: "user-1" },
  memberRestrictions: [{ companyId: "company-1", restricted: true, mode: "enforce" }] }) } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: vi.fn().mockResolvedValue({ companyIds: ["company-1"] }) } }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ companies: [{ id: "company-1", issuePrefix: "PAP" }], selectedCompanyId: "company-1", setSelectedCompanyId: vi.fn() }),
}));
vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({ useWorkspaceIsolationControls: () => ({ visible: true, loaded: true }) }));
// The admin Env editor stays a stub; the member's My env (memberMode) is the real editor.
vi.mock("./environment-variables-editor", async (importActual) => {
  const actual = await importActual<typeof import("./environment-variables-editor")>();
  const Actual = actual.EnvironmentVariablesEditor as unknown as ComponentType<Record<string, unknown>>;
  return { ...actual, EnvironmentVariablesEditor: (props: { memberMode?: boolean }) =>
    props.memberMode ? <Actual {...props} /> : <div data-testid="env-editor" /> };
});
vi.mock("./InlineEditor", () => ({ InlineEditor: ({ value }: { value?: ReactNode }) => <div>{value}</div> }));
vi.mock("./PathInstructionsModal", () => ({ ChoosePathButton: () => null }));
vi.mock("./ProjectAccessMembers", () => ({ ProjectAccessMembers: () => null }));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));
vi.mock("./ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <>{children}</>,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

const options = { repositories: [{ id: "2", fullName: "me/own", url: "https://github.com/me/own", connections: ["me"] }], connectionCount: 1, failedConnectionCount: 0 };
function body(method: string, path: string): unknown {
  if (path.endsWith("/project-repositories")) return options;
  if (path.endsWith("/git-authorization")) return gitAuth;
  if (path.endsWith("/member-env")) return { bindings: memberEnv };
  if (path.endsWith("/me/user-secrets")) return [{ definition: { id: "d1", key: "MY_TOKEN", name: "My token", status: "active" }, secret: null }];
  if (path.endsWith("/repositories")) return { ...project, lockedRepositoryIds: [] };
  if (method === "POST" && path.endsWith("/projects")) return { id: "project-new" };
  return {};
}

const project = {
  id: "project-1", companyId: C, urlKey: "project-1", name: "Client project", description: null, status: "in_progress",
  visibility: "open", goalIds: [], goals: [], primaryWorkspace: null, memberConfig: { open: true }, lockedRepositoryIds: [],
  workspaces: [] as ProjectWorkspace[],
} as unknown as Project;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

async function settle() {
  for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
}
const mySave = () => [...container.querySelectorAll('[data-testid="my-env"] button')].find((b) => b.textContent?.trim() === "Save");
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
  memberEnv = { A_VERY_LONG_ENVIRONMENT_VARIABLE_NAME_THAT_KEEPS_GOING: { type: "plain", value: "x".repeat(200) } };
  memberEnvPut = null;
  gitAuth = { grantId: null, authorizedByUserId: null, options: [{ grantId: "11111111-1111-4111-8111-111111111111", connectionName: "Mine", login: "me" }] };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    {
      const match = await classify(method, url.pathname);
      const klass = match.kind === "matched" ? match.entry.class : match.kind;
      sent.push({ request: `${method} ${url.pathname}`, klass });
      if (klass !== "open") {
        return new Response(JSON.stringify({ error: "refused", code: MEMBER_RESTRICTED_CODE }), { status: 403, headers: { "Content-Type": "application/json" } });
      }
    }
    if (method === "PUT" && url.pathname.endsWith("/member-env")) {
      const sentBindings = JSON.parse(String(init?.body)).bindings as Record<string, unknown>;
      const refused = memberEnvPut?.(sentBindings);
      if (refused) return refused;
      memberEnv = sentBindings;
    }
    return new Response(JSON.stringify(body(method, url.pathname)), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true, enableEnvironments: true, enableManagedSandboxOnly: false });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  vi.unstubAllGlobals();
});

const mount = (ui: ReactNode) => act(async () => root.render(
  <QueryClientProvider client={client}><TooltipProvider>{ui}</TooltipProvider></QueryClientProvider>));

describe("requests of the project screens for a restricted member under enforce", () => {
  it("sends only open-class requests over a visit that picks, saves, authorizes and revokes", async () => {
    await mount(<ProjectProperties project={project} onFieldUpdate={() => {}} />);
    await settle();
    await click(button("Add GitHub repo"));
    // The picker opens on focus when "Add GitHub repo" is pressed.
    await click([...document.querySelectorAll('[cmdk-item], [role="option"]')].find((o) => o.textContent?.includes("me/own")));
    await click(button("Save changes"));
    gitAuth = { ...gitAuth, grantId: "11111111-1111-4111-8111-111111111111" };
    await client.invalidateQueries();
    await settle();
    await click(button("Revoke authorization"));
    const requests = sent.map((entry) => entry.request);
    expect(requests).toContain("GET /api/companies/company-1/project-repositories");
    expect(requests).toContain("GET /api/projects/project-1/git-authorization");
    expect(requests).toContain("PUT /api/projects/project-1/repositories");
    expect(requests).toContain("PUT /api/projects/project-1/git-authorization");
    expect(sent.filter((entry) => entry.klass !== "open")).toEqual([]);
  });

  it("the new project dialog reads his catalogue and creates with his repositoryIds, open-class only", async () => {
    await mount(<NewProjectForm companyId={C} onClose={() => {}} />);
    await settle();
    expect(sent.map((entry) => entry.request)).toEqual(["GET /api/companies/company-1/project-repositories"]);
    expect(sent.filter((entry) => entry.klass !== "open")).toEqual([]);
  });

  it("My env reads and writes member-env, never a company route, and says whose runs it applies to", async () => {
    await mount(<ProjectProperties project={project} onFieldUpdate={() => {}} />);
    await settle();
    expect(container.textContent).toContain("My env");
    expect(container.textContent).toContain("applies to your own runs only");
    expect(container.textContent).toContain("keeps the project value");
    const input = container.querySelector<HTMLInputElement>('[data-testid="my-env"] input[aria-label="Variable value"]');
    expect(input?.value).toBe("x".repeat(200));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "changed");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(mySave());
    const requests = sent.map((entry) => entry.request);
    expect(requests).toContain("GET /api/projects/project-1/member-env");
    expect(requests).toContain("GET /api/companies/company-1/me/user-secrets");
    expect(requests).toContain("PUT /api/projects/project-1/member-env");
    expect(requests.filter((r) => /\/secrets|user-secret-definitions|environments/.test(r) && !r.includes("/me/user-secrets"))).toEqual([]);
    expect(sent.filter((entry) => entry.klass !== "open")).toEqual([]);
  });

  it("My env offers no company secret source", async () => {
    await mount(<ProjectProperties project={project} onFieldUpdate={() => {}} />);
    await settle();
    const trigger = container.querySelector<HTMLElement>('[data-testid="my-env"] button[aria-label="Value source"]')!;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      trigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();
    const menu = document.body.textContent ?? "";
    expect(menu).toContain("User secret");
    expect(menu).not.toContain("Organization secret");
    expect(container.textContent).not.toMatch(/Store as secret|Create secret/);
  });

  it("a 422 naming a key is shown on that key", async () => {
    memberEnvPut = () => new Response(JSON.stringify({ error: "My env may not set PATH: reserved", code: "member_env_key_refused", details: { key: "PATH", code: "member_env_key_refused" } }), { status: 422, headers: { "Content-Type": "application/json" } });
    memberEnv = { PATH: { type: "plain", value: "a" } };
    await mount(<ProjectProperties project={project} onFieldUpdate={() => {}} />);
    await settle();
    const input = container.querySelector<HTMLInputElement>('[data-testid="my-env"] input[aria-label="Variable value"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "b");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(mySave());
    expect(container.querySelector('[data-testid="my-env"] input[aria-label="Variable name"]')?.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector('[data-testid="my-env"]')?.textContent).toContain("My env may not set PATH");
  });
});
