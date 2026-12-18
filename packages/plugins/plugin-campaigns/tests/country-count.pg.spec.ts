/** W1-08: the GB count runs for real: only GB (and its aliases UK, United Kingdom), only the ids asked for, not deleted contacts. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countContactsInCountry } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "b2b8f471-edba-4d05-abce-f15e99a94d9a";

describe.skipIf(!available)("countContactsInCountry (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
    const add = (id: string, country: string | null, deleted = false) =>
      h.client.query(`INSERT INTO ${NAMESPACE}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, country, deleted) VALUES ($1, $2, $1, '{}', '{}', 'lead', '{}', '{}', now(), $3, $4)`, [id, CO, country, deleted]);
    await add("gb", "GB");
    await add("gb-lower", " gb ");
    await add("uk", "UK");
    await add("name", "United Kingdom");
    await add("za", "ZA");
    await add("none", null);
    await add("gone", "GB", true);
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });

  it("counts only GB and its aliases, only the asked ids, never a deleted contact", async () => {
    const all = ["gb", "gb-lower", "uk", "name", "za", "none", "gone", "missing"];
    expect(await countContactsInCountry(h.ctx, CO, all, "GB")).toBe(4);
    expect(await countContactsInCountry(h.ctx, CO, ["za", "none"], "GB")).toBe(0);
    expect(await countContactsInCountry(h.ctx, CO, ["gb", "gb"], "gb")).toBe(1);
    expect(await countContactsInCountry(h.ctx, CO, [], "GB")).toBe(0);
  });
});
