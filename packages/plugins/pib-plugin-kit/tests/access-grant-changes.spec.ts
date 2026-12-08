import { describe, expect, it } from "vitest";
import { grantChangesByCompany } from "../src/access/grant-changes.js";

describe("grantChangesByCompany (PAR-15255 T4 count script)", () => {
  it("counts per company the stored grants that hold a non-scopable key under linked", () => {
    const rows = [
      { companyId: "b", stateKey: "u:1", value: { preset: "clientManager", allow: ["accounting.ledger:view"] } },
      { companyId: "b", stateKey: "u:2", value: { preset: "clientManager", allow: [] } },
      { companyId: "b", stateKey: "u:3", value: { preset: "viewer", allow: [] } },
      { companyId: "a", stateKey: "u:4", value: { preset: "client", allow: ["billing.reports:view"], scopeOverrides: { billing: "all" } } },
      { companyId: "a", stateKey: "company", value: { mode: "off" } },
      { companyId: "a", stateKey: "u:5", value: "not a grant" },
    ];
    expect(grantChangesByCompany(rows)).toEqual([
      { companyId: "a", grants: 1, changed: [] },
      { companyId: "b", grants: 3, changed: [{ userId: "1", keys: ["accounting.ledger:view"] }] },
    ]);
  });
});
