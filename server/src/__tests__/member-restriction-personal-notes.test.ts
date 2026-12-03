import { describe, expect, it } from "vitest";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";

describe("member restriction route table: personal notes", () => {
  const EXPECTED: Array<[string, string]> = [
    ["GET", "/api/companies/:companyId/personal-notes"],
    ["POST", "/api/companies/:companyId/personal-notes"],
    ["POST", "/api/companies/:companyId/personal-notes/daily"],
    ["GET", "/api/companies/:companyId/personal-notes/:noteId"],
    ["PATCH", "/api/companies/:companyId/personal-notes/:noteId"],
    ["DELETE", "/api/companies/:companyId/personal-notes/:noteId"],
    ["POST", "/api/companies/:companyId/personal-notes/:noteId/schedule-handoff"],
    ["DELETE", "/api/companies/:companyId/personal-notes/:noteId/schedule-handoff"],
    ["POST", "/api/companies/:companyId/personal-notes/:noteId/dispatch-now"],
    ["POST", "/api/companies/:companyId/personal-notes/:noteId/record-handoff"],
    ["POST", "/api/companies/:companyId/personal-notes/:noteId/split-tasks"],
  ];

  it("marks all personal-notes endpoints as open for restricted members (per-user private on the route)", () => {
    for (const [method, path] of EXPECTED) {
      const entry = MEMBER_RESTRICTION_ROUTE_TABLE.find((row) => row.method === method && row.path === path);
      expect(entry, `${method} ${path}`).toBeDefined();
      expect(entry?.class, `${method} ${path}`).toBe("open");
    }
  });
});
