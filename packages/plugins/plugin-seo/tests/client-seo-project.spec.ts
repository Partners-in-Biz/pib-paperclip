import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureClientSeoProject, parseCrmSeoProjectId } from "../src/ui/crm-profile.js";

describe("parseCrmSeoProjectId", () => {
  it("prefers kind=seo, ignores archived and non-SEO projects, and falls back to · SEO name", () => {
    expect(
      parseCrmSeoProjectId({
        data: {
          projects: {
            linked: [
              { projectId: "p-web", name: "Humanaut · Website", kind: "website", archived: false },
              { projectId: "p-arch", name: "Humanaut · SEO", kind: "seo", archived: true },
              { projectId: "p-seo", name: "Humanaut SEO Work", kind: "seo", archived: false },
            ],
          },
        },
      }),
    ).toBe("p-seo");

    expect(
      parseCrmSeoProjectId({
        projects: {
          linked: [
            { projectId: "p-web", name: "Humanaut · Website", kind: "website", archived: false },
            { projectId: "p-named", name: "Humanaut · SEO", kind: null, archived: false },
          ],
        },
      }),
    ).toBe("p-named");

    expect(
      parseCrmSeoProjectId({
        projects: {
          linked: [{ projectId: "p-web", name: "Humanaut · Website", kind: "website", archived: false }],
        },
      }),
    ).toBeNull();
  });
});

describe("ensureClientSeoProject", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("auto-creates '<Client> · SEO' and links it in CRM when no SEO project exists", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.endsWith("/crm.client-workspace")) {
        return new Response(JSON.stringify({ projects: { linked: [] } }), { status: 200 });
      }
      if (url.endsWith("/projects") && method === "GET") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith("/projects") && method === "POST") {
        return new Response(JSON.stringify({ id: "proj-new-seo", name: "Humanaut · SEO" }), { status: 201 });
      }
      if (url.endsWith("/crm.link-client-project")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const id = await ensureClientSeoProject("co-1", { kind: "company", id: "crm-humanaut" }, "Humanaut");
    expect(id).toBe("proj-new-seo");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/plugins/partnersinbiz.crm/actions/crm.client-workspace",
      "GET /api/companies/co-1/projects",
      "POST /api/companies/co-1/projects",
      "POST /api/plugins/partnersinbiz.crm/actions/crm.link-client-project",
    ]);
    expect(calls[2]?.body).toEqual({ name: "Humanaut · SEO", status: "backlog" });
    expect(calls[3]?.body).toEqual({
      companyId: "co-1",
      params: { client: "company:crm-humanaut", projectId: "proj-new-seo", kind: "seo" },
    });
  });

  it("returns an existing linked SEO project without creating a duplicate", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ projects: { linked: [{ projectId: "proj-existing", name: "Humanaut · SEO", kind: "seo", archived: false }] } }),
        { status: 200 },
      ),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const id = await ensureClientSeoProject("co-1", { kind: "company", id: "crm-humanaut" }, "Humanaut");
    expect(id).toBe("proj-existing");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
