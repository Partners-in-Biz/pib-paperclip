/** PAR-9246: the client-leads page and the consent lookup on a real Postgres (keyset paging and the array lookup the fake db cannot run). */
import { describe, expect, it } from "vitest";
import { NAMESPACE } from "../src/namespace.js";
import { consentsForSubjects } from "../src/lead-store.js";
import { clientLeadsPage } from "../src/store.js";
import { embeddedAvailable, startPg } from "./helpers/pg.js";

const available = await embeddedAvailable();

describe.skipIf(!available)("client-leads reads on Postgres", () => {
  it("pages one client's leads newest first by (captured_at, key), never another client's or company's", async () => {
    const pg = await startPg();
    const q = (sql: string, values: unknown[] = []) => pg.client.query(sql, values);
    try {
      const add = (id: string, co: string, ref: string, at: string) =>
        q(`INSERT INTO ${NAMESPACE}.client_leads (id, key, company_id, client_kind, client_ref, source, email, captured_at) VALUES ($1, $1, $2, 'company', $3, 'form', $4, $5::timestamptz)`, [id, co, ref, `${id}@x.test`, at]);
      await add("a", "co-1", "acme", "2026-12-03T10:00:00Z");
      await add("b", "co-1", "acme", "2026-12-02T10:00:00Z");
      await add("c", "co-1", "acme", "2026-12-02T10:00:00Z"); // same time as b: the key breaks the tie
      await add("d", "co-1", "acme", "2026-12-01T10:00:00Z");
      await add("x", "co-1", "globex", "2026-12-05T10:00:00Z");
      await add("y", "co-2", "acme", "2026-12-05T10:00:00Z");
      const seen: string[] = [];
      let after: { capturedAt: string; key: string } | null = null;
      for (let page = 0; page < 5; page += 1) {
        const rows = await clientLeadsPage(pg.ctx, "co-1", "company", "acme", 2, after);
        seen.push(...rows.map((row) => row.key));
        if (rows.length < 2) break;
        const last = rows[rows.length - 1]!;
        after = { capturedAt: last.capturedAt!, key: last.key };
      }
      expect(seen).toEqual(["a", "c", "b", "d"]);
    } finally {
      await pg.stop();
    }
  }, 30_000); // starts its own Postgres: over the 5s default on a busy CI runner

  it("reads consent of one sender for many subjects and purposes", async () => {
    const pg = await startPg();
    const q = (sql: string, values: unknown[] = []) => pg.client.query(sql, values);
    try {
      const add = (id: string, co: string, sender: string, subject: string, purpose: string) =>
        q(`INSERT INTO ${NAMESPACE}.consent_records (id, company_id, sender_key, subject_key, purpose, basis, granted, source, recorded_at) VALUES ($1, $2, $3, $4, $5, 'consent', true, 'form', now())`, [id, co, sender, subject, purpose]);
      await add("1", "co-1", "company:acme", "email:a@x.test", "marketing_email");
      await add("2", "co-1", "company:acme", "phone:+2782", "marketing_sms");
      await add("3", "co-1", "own", "email:a@x.test", "marketing_email"); // our list, not the client's
      await add("4", "co-1", "company:acme", "email:a@x.test", "newsletter");
      await add("5", "co-2", "company:acme", "email:a@x.test", "marketing_email");
      const rows = await consentsForSubjects(pg.ctx, "co-1", "company:acme", ["email:a@x.test", "phone:+2782", "email:a@x.test"], ["marketing_email", "marketing_sms"]);
      expect(rows.map((row) => row.id).sort()).toEqual(["1", "2"]);
      expect(await consentsForSubjects(pg.ctx, "co-1", "company:acme", [], ["marketing_email"])).toEqual([]);
    } finally {
      await pg.stop();
    }
  });
});
