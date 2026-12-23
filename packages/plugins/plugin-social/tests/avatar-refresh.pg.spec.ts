/** Which accounts the picture renewal reads, against the real schema (PAR-23255). */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { startEmbeddedPg } from "@partnersinbiz/pib-plugin-kit/pg-testing";
import { describe, expect, it } from "vitest";
import { accountsWithAvatar, insertManualAccount } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const EMBEDDED = fileURLToPath(new URL("../../../db/node_modules/embedded-postgres/dist/index.js", import.meta.url));
// Postgres refuses to start as root (the VPS deploy gate).
const available = process.getuid?.() !== 0 && await import(EMBEDDED).then(() => true, () => false);

type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>; connect: () => Promise<void>; end: () => Promise<void> };

describe.skipIf(!available)("accountsWithAvatar (postgres)", () => {
  it("skips disabled, needs-reconnect, token-less, picture-less and other companies' accounts", async () => {
    const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (o: Record<string, unknown>) => { stop: () => Promise<void>; getPgClient: () => PgClient } };
    const { pg, dir } = await startEmbeddedPg(EmbeddedPostgres as never, "social-avatar-pg-");
    const client = (pg as unknown as { getPgClient: () => PgClient }).getPgClient();
    try {
      await client.connect();
      await client.query(`CREATE SCHEMA ${NAMESPACE}`);
      for (const f of readdirSync(MIGRATIONS).sort()) await client.query(readFileSync(join(MIGRATIONS, f), "utf8"));
      const ctx = {
        db: {
          namespace: NAMESPACE,
          execute: async (sql: string, params: unknown[] = []) => (await client.query(sql, params), { rowCount: 1 }),
          query: async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows,
        },
      } as unknown as PluginContext;
      const add = async (name: string, set: Record<string, unknown>, companyId = "co") => {
        const { id } = await insertManualAccount(ctx, {
          company_id: companyId, platform: "facebook", display_name: name, external_id: name, handle: name, meta: {}, scope: "org",
          owner_user_id: null, client_kind: null, client_ref: null, client_name: null, created_by_user_id: null,
        });
        const row = { status: "connected", secret_ref: null, manual: false, token_enc: "v1.x", avatar_url: "https://a.test/p.jpg", ...set };
        await client.query(
          `UPDATE ${NAMESPACE}.accounts SET status = $2, secret_ref = $3, manual = $4, token_enc = $5, avatar_url = $6 WHERE id = $1`,
          [id, row.status, row.secret_ref, row.manual, row.token_enc, row.avatar_url],
        );
      };
      await add("connected", {});
      await add("expiring", { status: "expiring" });
      await add("disabled", { status: "disabled" });
      await add("reconnect", { status: "needs_reconnect" });
      await add("other", {}, "co-2");
      await add("no-token", { token_enc: null, secret_ref: "manual" });
      await add("no-picture", { avatar_url: null });

      expect((await accountsWithAvatar(ctx, "co")).map((row) => row.display_name).sort()).toEqual(["connected", "expiring"]);
    } finally {
      await client.end();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
