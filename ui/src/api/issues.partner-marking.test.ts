import { beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() }));

vi.mock("./client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client")>()),
  api: mockApi,
}));

import { issuesApi } from "./issues";

describe("issuesApi partner marking (M4)", () => {
  beforeEach(() => {
    Object.values(mockApi).forEach((m) => m.mockReset());
    mockApi.put.mockResolvedValue({});
    mockApi.post.mockResolvedValue({ id: "c1", issueId: "i1", body: "x" });
  });

  it("marks a task with the one PUT", async () => {
    await issuesApi.setExternalVisibility("i1", "shared");
    expect(mockApi.put).toHaveBeenCalledWith("/issues/i1/external-visibility", { externalVisibility: "shared" });
  });

  it("marks a comment with its own PUT", async () => {
    await issuesApi.setCommentVisibility("i1", "c1", "internal");
    expect(mockApi.put).toHaveBeenCalledWith("/issues/i1/comments/c1/visibility", { visibility: "internal" });
  });

  it("sends visibility on a new comment only when it is shared", async () => {
    await issuesApi.addComment("i1", "hello", undefined, undefined, undefined, "req-1", "shared").catch(() => undefined);
    expect(mockApi.post.mock.calls[0]?.[1]).toMatchObject({ body: "hello", visibility: "shared" });
    mockApi.post.mockClear();
    await issuesApi.addComment("i1", "hello", undefined, undefined, undefined, "req-2").catch(() => undefined);
    expect(mockApi.post.mock.calls[0]?.[1]).not.toHaveProperty("visibility");
  });
});
