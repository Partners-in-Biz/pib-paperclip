import { describe, expect, it } from "vitest";
import { managerUserIdsOf, projectSyncNote, syncManagersToProjects } from "../src/ui/project-access-sync.js";

describe("CRM Managed by -> linked Paperclip Projects sync", () => {
  it("extracts unique non-empty user ids from owner + extra managers", () => {
    expect(managerUserIdsOf({ ownerUserId: "u1", managerUserIds: ["u2", "u1", " ", "u3"] })).toEqual(["u1", "u2", "u3"]);
    expect(managerUserIdsOf(null)).toEqual([]);
  });

  it("adds missing managers, skips existing ones, and removes dropped managers", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (method === "GET") {
        return new Response(
          JSON.stringify([
            { id: "m-u1", subjectType: "user", subjectId: "u1" },
            { id: "m-old", subjectType: "user", subjectId: "u-old" },
            { id: "m-agent", subjectType: "agent", subjectId: "a1" },
          ]),
          { status: 200 },
        );
      }
      if (method === "POST") return new Response(JSON.stringify({ id: "m-new" }), { status: 201 });
      if (method === "DELETE") return new Response(JSON.stringify({ id: "m-old" }), { status: 200 });
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const result = await syncManagersToProjects({
      companyId: "co-1",
      projectIds: ["proj-1"],
      beforeUserIds: ["u1", "u-old"],
      afterUserIds: ["u1", "u-stean"],
      fetchImpl: fakeFetch,
    });

    expect(result).toEqual({ syncedProjects: 1, failedProjects: 0, added: 1, removed: 1 });
    expect(calls).toEqual([
      { method: "GET", url: "/api/projects/proj-1/access-members?companyId=co-1", body: undefined },
      { method: "POST", url: "/api/projects/proj-1/access-members?companyId=co-1", body: { subjectType: "user", subjectId: "u-stean" } },
      { method: "DELETE", url: "/api/projects/proj-1/access-members/m-old?companyId=co-1", body: undefined },
    ]);
    expect(projectSyncNote(result)).toBe("Synced access to 1 linked project.");
  });

  it("treats 422 (project privacy owner) and 404 on DELETE as already settled", async () => {
    const fakeFetch = (async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        return new Response(
          JSON.stringify([{ id: "m-owner", subjectType: "user", subjectId: "u-owner" }]),
          { status: 200 },
        );
      }
      if (method === "DELETE") return new Response(JSON.stringify({ error: "The project privacy owner cannot be removed" }), { status: 422 });
      return new Response(JSON.stringify({ id: "m-added" }), { status: 201 });
    }) as unknown as typeof fetch;

    const result = await syncManagersToProjects({
      companyId: "co-1",
      projectIds: ["proj-1"],
      beforeUserIds: ["u-owner"],
      afterUserIds: ["u-new"],
      fetchImpl: fakeFetch,
    });

    expect(result).toEqual({ syncedProjects: 1, failedProjects: 0, added: 1, removed: 0 });
  });

  it("reports failed projects without aborting the rest of the batch", async () => {
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.includes("proj-bad")) return new Response("forbidden", { status: 403 });
      if (method === "GET") return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({ id: "m-1" }), { status: 201 });
    }) as unknown as typeof fetch;

    const result = await syncManagersToProjects({
      companyId: "co-1",
      projectIds: ["proj-bad", "proj-ok"],
      beforeUserIds: [],
      afterUserIds: ["u-stean"],
      fetchImpl: fakeFetch,
    });

    expect(result).toEqual({ syncedProjects: 1, failedProjects: 1, added: 1, removed: 0 });
    expect(projectSyncNote(result)).toContain("Could not sync 1 linked project");
  });

  it("returns zeros and no note when there are no linked projects", async () => {
    const result = await syncManagersToProjects({
      companyId: "co-1",
      projectIds: [],
      beforeUserIds: [],
      afterUserIds: ["u-stean"],
    });
    expect(result).toEqual({ syncedProjects: 0, failedProjects: 0, added: 0, removed: 0 });
    expect(projectSyncNote(result)).toBeNull();
  });
});
