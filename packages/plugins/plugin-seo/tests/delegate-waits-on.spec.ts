/** PAR-16446: the real `delegateWaitsOn` (not mocked) keeps outreach off the delegate and page changes on it. */
import { describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ taskType: "page-write" }));
vi.mock("../src/db.js", async (orig) => ({
  ...(await orig<typeof import("../src/db.js")>()),
  getSprint: vi.fn(async () => ({ id: "sp-1", siteUrl: "https://x.test", siteAccess: null, siteId: null, changePolicy: null })),
  getTask: vi.fn(async () => ({ id: "t-1", sprintId: "sp-1", taskType: gate.taskType })),
}));
vi.mock("../src/service/page-apply.js", async (orig) => ({
  ...(await orig<typeof import("../src/service/page-apply.js")>()),
  hasPageLock: vi.fn(() => false),
  taskPageSet: vi.fn(async () => []),
  signoffRefusal: vi.fn(async () => null), // the delegate's own grant gate says yes for everything
  pageApplyRefusal: vi.fn(async () => null),
}));

import { delegateWaitsOn } from "../src/cockpit.js";

const env = { ctx: { db: {}, logger: { info: vi.fn() } } } as never;
const ask = (taskType: string) => { gate.taskType = taskType; return delegateWaitsOn(env, "co-1", "sp-1", "t-1", "agent-del", "review"); };

describe("delegateWaitsOn (real)", () => {
  it.each(["review-requests", "link-trade-dm", "guest-post-pitch", "community-post", "geo-citation-outreach", "audit-announce"])(
    "%s is never the delegate's", async (type) => { expect(await ask(type)).toBeNull(); });
  it("page-write still goes to the delegate", async () => {
    expect(await ask("page-write")).toEqual({ kind: "agent", agentId: "agent-del" });
  });
});
