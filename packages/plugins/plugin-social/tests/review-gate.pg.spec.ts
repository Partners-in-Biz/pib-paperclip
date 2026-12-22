/** PAR-18527 on real Postgres: migration 024 adds content_version; a verdict keeps it; the gate reads it after the time changes. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scopeKeyOf } from "../src/approval-policy.js";
import { postFingerprint } from "../src/content-hash.js";
import { getPost, setPostOutcome, setPostStatus, type PostRow } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { reviewGateRefusal } from "../src/review-gate.js";
import { outcomesForPost, recordOutcome } from "../src/review-outcomes.js";
import { consentInLedger, consentNote } from "../src/tiktok-consent.js";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const EMBEDDED = fileURLToPath(new URL("../../../db/node_modules/embedded-postgres/dist/index.js", import.meta.url));
// Postgres refuses to start as root (the VPS deploy gate).
const available = process.getuid?.() !== 0 && await import(EMBEDDED).then(() => true, () => false);

type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>; connect: () => Promise<void>; end: () => Promise<void> };

describe.skipIf(!available)("review gate (postgres)", () => {
  let client: PgClient;
  let stop: () => Promise<void>;
  let ctx: PluginContext;

  beforeAll(async () => {
    const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (o: Record<string, unknown>) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
    const { createServer } = await import("node:net");
    const port = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const dir = mkdtempSync(join(tmpdir(), "social-pg-"));
    const pg = new EmbeddedPostgres({ databaseDir: dir, user: "t", password: "t", port, persistent: false, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();
    await client.query(`CREATE SCHEMA ${NAMESPACE}`);
    for (const f of readdirSync(MIGRATIONS).sort()) await client.query(readFileSync(join(MIGRATIONS, f), "utf8"));
    ctx = {
      db: {
        namespace: NAMESPACE,
        execute: async (sql: string, params: unknown[] = []) => ({ rowCount: (await client.query(sql, params)).rowCount ?? 0 }),
        query: async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows,
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as unknown as PluginContext;
    await client.query(`INSERT INTO ${NAMESPACE}.accounts (id, company_id, platform, scope, display_name) VALUES ('li', 'co', 'linkedin', 'org', 'PIB')`);
    await client.query(`INSERT INTO ${NAMESPACE}.posts (id, company_id, body, status, scheduled_at, client_kind, client_ref) VALUES ('p', 'co', 'Three steps: claim, send, go live.', 'approved', '2026-12-10T10:00:00Z', 'company', 'brand')`);
    await client.query(`INSERT INTO ${NAMESPACE}.destinations (id, company_id, post_id, account_id) VALUES ('d', 'co', 'p', 'li')`);
    await client.query(`INSERT INTO ${NAMESPACE}.approval_policies (company_id, scope_key, client_kind, client_ref, require_reviewer) VALUES ('co', $1, 'company', 'brand', true)`, [scopeKeyOf({ kind: "company", id: "brand" })]);
    stop = async () => {
      await client.end();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    };
  }, 90_000);
  afterAll(async () => {
    await stop?.();
  });

  const post = async () => (await client.query(`SELECT * FROM ${NAMESPACE}.posts WHERE id = 'p'`)).rows[0] as unknown as PostRow;

  it("keeps the content version with the verdict, and the pass still counts after the time changed", async () => {
    const before = await post();
    const fp = await postFingerprint(ctx, before);
    await recordOutcome(ctx, { companyId: "co", post: before, platforms: ["linkedin"], stage: "reviewer", outcome: "approved", contentHash: fp.hash, contentVersion: fp.version, via: "tool", actor: { agentId: "rev" } });
    expect((await outcomesForPost(ctx, "co", "p"))[0]).toMatchObject({ stage: "reviewer", content_hash: fp.hash, content_version: fp.version });
    await client.query(`UPDATE ${NAMESPACE}.posts SET scheduled_at = '2026-12-12T08:00:00Z' WHERE id = 'p'`);
    expect(await reviewGateRefusal(ctx, "co", await post())).toBeNull();
  });

  it("refuses once a later stage asked for changes", async () => {
    const now = await post();
    const fp = await postFingerprint(ctx, now);
    await recordOutcome(ctx, { companyId: "co", post: now, platforms: ["linkedin"], stage: "owner", outcome: "changes", contentHash: fp.hash, contentVersion: fp.version, via: "delegate", actor: { agentId: "rhea" }, note: "Hook is off." });
    expect(await reviewGateRefusal(ctx, "co", now)).toMatchObject({ unreadable: false, message: expect.stringContaining("the delegated approver asked for changes") });
  });

  it("going back to draft is stamped by the database, and a TikTok consent from before it stops counting (PAR-22506)", async () => {
    const consent = async () => {
      const row = (await getPost(ctx, "co", "p"))!;
      const { hash } = await postFingerprint(ctx, row);
      return { row, hash, counts: consentInLedger(await outcomesForPost(ctx, "co", "p"), row, hash) };
    };
    const click = async () => {
      const { row, hash } = await consent();
      await recordOutcome(ctx, { companyId: "co", post: row, platforms: ["tiktok"], stage: "owner", outcome: "approved", contentHash: hash, via: "ui", actor: { userId: "u" }, note: consentNote(row) });
    };
    const wait = () => client.query("SELECT pg_sleep(0.01)");
    await click();
    expect(await consent()).toMatchObject({ row: { drafted_at: null }, counts: true });
    await setPostStatus(ctx, "co", "p", ["approved"], "draft");
    expect(await consent()).toMatchObject({ row: { status: "draft", drafted_at: expect.any(Date) }, counts: false });
    await setPostStatus(ctx, "co", "p", ["draft"], "review");
    expect((await consent()).counts).toBe(false);
    await wait();
    await click();
    expect((await consent()).counts).toBe(true);
    await setPostStatus(ctx, "co", "p", ["review"], "approved");
    expect((await consent()).counts).toBe(true);
    await wait();
    await setPostOutcome(ctx, "p", { status: "draft", error: null, publishedAt: false });
    expect((await consent()).counts).toBe(false);
  });
});
