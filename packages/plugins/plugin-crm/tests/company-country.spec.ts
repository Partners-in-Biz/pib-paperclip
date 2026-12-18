import { describe, expect, it } from "vitest";
import { boot, CO, tool } from "./helpers/crm.js";
import type { Row } from "./helpers/fake-db.js";

// The shared fake db answers the change-window query with nothing and does not run `custom->>'country'`: here every
// company counts as changed, and the select's `country` is read from custom the way Postgres would.
const customOf = (row: Row) => (typeof row.custom === "string" ? JSON.parse(row.custom) : (row.custom ?? {})) as Record<string, unknown>;
const changedCompanies = [
  /FROM \S+\.companies\s+WHERE company_id = \$1 AND \(\$2::int IS NULL/,
  (p: unknown[], s: Record<string, Row[]>) =>
    (s.companies ?? []).filter((row) => row.company_id === p[0]).map((row) => ({ ...row, country: (customOf(row).country as string | undefined) ?? null })),
] as never;

const acme = (store: Record<string, Row[]>) => store.companies!.find((item) => item.id === "acme")!;

describe("company country (PAR-20856)", () => {
  it("update-company keeps country as custom.country, upper case, and company.upserted carries it", async () => {
    const { harness, store, emit } = await boot({ routes: [changedCompanies] });
    await tool(harness, "update-company", { companyRecordId: "company:acme", country: " za " });
    expect(customOf(acme(store)).country).toBe("ZA");
    expect(emit).toHaveBeenCalledWith("company.upserted", CO, expect.objectContaining({ id: "acme", country: "ZA" }));
  });

  it("a value that is not two letters is left out and the rest of the call goes on; an empty value clears it", async () => {
    const { harness, store } = await boot();
    await tool(harness, "update-company", { companyRecordId: "acme", country: "GB" });
    await tool(harness, "update-company", { companyRecordId: "acme", country: "South Africa", phone: "+27 21 555 0100" });
    expect(customOf(acme(store)).country).toBe("GB");
    expect(acme(store).phone).toBe("+27 21 555 0100");
    await tool(harness, "update-company", { companyRecordId: "acme", country: "" });
    expect(customOf(acme(store)).country ?? null).toBeNull();
  });

  it("create-company keeps a valid country, and a match fills it only when empty", async () => {
    const { harness, store } = await boot();
    const created = await tool(harness, "create-company", { name: "Brand New Co", country: "za" });
    expect(created.custom).toMatchObject({ country: "ZA" });
    const bad = await tool(harness, "create-company", { name: "Other Co", country: "Z1" });
    expect(bad.custom?.country).toBeUndefined();

    const matched = await tool(harness, "create-company", { name: "Acme Plumbing", country: "ZA" });
    expect(matched).toMatchObject({ id: "acme", matched: true });
    expect(matched.filled).toContain("country");
    expect(customOf(acme(store)).country).toBe("ZA");
    const again = await tool(harness, "create-company", { name: "Acme Plumbing", country: "GB" });
    expect(again.filled).not.toContain("country");
    expect(customOf(acme(store)).country).toBe("ZA");
  });
});
