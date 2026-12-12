import { describe, expect, it } from "vitest";
import { canTakeOverTask, summarizeTakeOver } from "./taskTakeOver";

const access = (role: "owner" | "admin" | "member", admin = false, status = "active") =>
  ({ isInstanceAdmin: admin, memberships: [{ companyId: "c1", membershipRole: role, status }] }) as never;

describe("canTakeOverTask", () => {
  it("shows for an active owner and an instance admin only", () => {
    expect(canTakeOverTask("c1", access("owner"))).toBe(true);
    expect(canTakeOverTask("c1", access("member", true))).toBe(true);
    expect(canTakeOverTask("c1", access("admin"))).toBe(false);
    expect(canTakeOverTask("c1", access("member"))).toBe(false);
    expect(canTakeOverTask("c1", access("owner", false, "suspended"))).toBe(false);
    expect(canTakeOverTask("c2", access("owner"))).toBe(false);
    expect(canTakeOverTask("c1", null)).toBe(false);
  });
});

describe("summarizeTakeOver", () => {
  it("counts rows and subtasks", () => {
    const s = summarizeTakeOver({
      issueId: "a",
      tasks: [
        { issueId: "a", removedUserIds: ["u1", "u2"], removedUnprovenWrites: 1 },
        { issueId: "b", removedUserIds: ["u1"], removedUnprovenWrites: 0 },
      ],
    });
    expect(s).toEqual({ rows: 4, people: 2, unprovenWrites: 1, subtasks: 1, tasks: 2 });
  });
});
