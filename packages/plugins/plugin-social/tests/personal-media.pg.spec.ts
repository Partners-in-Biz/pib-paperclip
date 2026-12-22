/**
 * PAR-22324 on real Postgres: an agent puts an image with alt text on a personal draft it made. The asset is the queue owner's
 * alone, nothing goes to Drive, and only the owner can approve the post. Migrations and SQL are the plugin's own.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { DriveSaveResult } from "@partnersinbiz/pib-plugin-kit";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { completeApproval, recordReviewerVerdict } from "../src/approval-flow.js";
import { scopeKeyOf } from "../src/approval-policy.js";
import { storeRenderedAsset, type AssetPathDeps } from "../src/asset-path.js";
import { getPost, listPersonalMediaAssets, updatePostContent } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { createPersonalDraftRecord } from "../src/personal-draft.js";
import { createPostRecord, getPostDetail, listMediaRecord, runReviewsNowRecord, transitionPost, updatePostRecord } from "../src/service.js";
import { fakeCtx, mockFetch } from "./helpers.js";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const EMBEDDED = fileURLToPath(new URL("../../../db/node_modules/embedded-postgres/dist/index.js", import.meta.url));
// Postgres refuses to start as root (the VPS deploy gate).
const available = process.getuid?.() !== 0 && await import(EMBEDDED).then(() => true, () => false);

type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>; connect: () => Promise<void>; end: () => Promise<void> };
type Drive = NonNullable<AssetPathDeps["driveSave"]>;

const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32(13), Buffer.from("IHDR"), u32(1080), u32(1350), Buffer.alloc(5), Buffer.alloc(4096, 9)]).toString("base64");
const ALT = "Bar chart: leads doubled in March";

const AGENT = { companyId: "co", userId: null, agentId: "ag-1", runId: "run-1", isAgent: true };
const OTHER_AGENT = { ...AGENT, agentId: "ag-2" };
const OWNER = { companyId: "co", userId: "user-1", agentId: null, runId: null, isAgent: false };
const OTHER_PERSON = { ...OWNER, userId: "user-2" };
const saved: DriveSaveResult = { status: "saved", requestId: "r1", driveFileId: "drv-1", url: "https://drive.example.com/f/drv-1" };

describe.skipIf(!available)("media on a personal draft (postgres)", () => {
  let client: PgClient;
  let stop: () => Promise<void>;
  let ctx: PluginContext;
  const emit = vi.fn(async () => undefined);
  const driveSave = vi.fn<Drive>(async () => saved);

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
    ctx = fakeCtx({
      db: {
        namespace: NAMESPACE,
        execute: async (sql: string, params: unknown[] = []) => ({ rowCount: (await client.query(sql, params)).rowCount ?? 0 }),
        query: async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows,
      },
      config: {
        get: async () => ({
          publicBaseUrl: "https://paperclip.example.com",
          r2: { accountId: "acc", bucket: "media", accessKeyId: "AK", secretAccessKey: { type: "secret_ref", secretId: "s" }, publicMediaBaseUrl: "https://media.example.com" },
        }),
      },
      secrets: { resolve: async () => "SK" },
      companies: { get: async () => ({ id: "co", name: "Test Co", issuePrefix: "PAR" }) },
      events: { emit },
    });
    await client.query(`INSERT INTO ${NAMESPACE}.accounts (id, company_id, platform, scope, owner_user_id, display_name) VALUES ('me', 'co', 'linkedin', 'personal', 'user-1', 'Me')`);
    await client.query(`INSERT INTO ${NAMESPACE}.crm_companies (id, company_id, name, updated_at) VALUES ('c1', 'co', 'Acme', now())`);
    stop = async () => {
      await client.end();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    };
  }, 90_000);
  afterAll(async () => {
    await stop?.();
  });
  beforeEach(() => {
    emit.mockClear();
    driveSave.mockClear();
    mockFetch([[/^PUT https:\/\/acc\.r2\.cloudflarestorage\.com\//, () => new Response("", { status: 200 })]]);
  });
  afterEach(() => vi.unstubAllGlobals());

  const draft = async () => (await createPersonalDraftRecord(ctx, AGENT, { targetUserId: "user-1", body: "Leads doubled.", accountIds: ["me"] })).id;
  const store = (viewer: typeof AGENT, postId: string) => storeRenderedAsset(ctx, viewer, { contentBase64: PNG, altText: ALT, name: "chart.png", postId }, { driveSave });
  const setStatus = (id: string, status: string) => client.query(`UPDATE ${NAMESPACE}.posts SET status = $2 WHERE id = $1`, [id, status]);
  const assetCount = async () => Number((await client.query(`SELECT count(*) AS n FROM ${NAMESPACE}.media_assets`)).rows[0]!.n);
  const statusOf = async (id: string) => (await getPost(ctx, "co", id))!.status;

  it("puts the image and its alt text on the draft, with no Drive copy and no hand-off to Studio", async () => {
    const id = await draft();
    const out = await store(AGENT, id);
    expect(out.attached).toEqual({ ok: true, postId: id });
    expect(out.drive).toBeNull();
    expect(driveSave).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    const post = await getPostDetail(ctx, AGENT, id);
    expect(post.status).toBe("draft");
    expect(post.media).toEqual([expect.objectContaining({ assetId: out.asset.id, kind: "image", altText: ALT, width: 1080, height: 1350 })]);
  });

  it("shows the asset only in its owner's library", async () => {
    const { asset } = await store(AGENT, await draft());
    for (const [viewer, params] of [[AGENT, {}], [OWNER, {}], [AGENT, { client: "company:c1" }]] as const) {
      expect((await listMediaRecord(ctx, viewer, params)).map((a) => a.id)).not.toContain(asset.id);
    }
    expect((await listPersonalMediaAssets(ctx, "co", "user-2")).map((a) => a.id)).not.toContain(asset.id);
    expect((await listPersonalMediaAssets(ctx, "co", "user-1")).map((a) => a.id)).toContain(asset.id);
  });

  it("the asset id does not work on a company post or in another person's queue", async () => {
    const { asset } = await store(AGENT, await draft());
    await expect(createPostRecord(ctx, AGENT, { body: "Company post", mediaAssetIds: [asset.id] })).rejects.toThrow(/Unknown media asset/);
    await expect(createPersonalDraftRecord(ctx, OTHER_PERSON, { targetUserId: "user-2", body: "Mine", mediaAssetIds: [asset.id] })).rejects.toThrow(/Unknown media asset/);
  });

  it.each(["review", "approved", "scheduled", "publishing", "published", "failed"])("refuses a personal post that is %s, before anything is stored", async (status) => {
    const id = await draft();
    await setStatus(id, status);
    const before = await assetCount();
    await expect(store(AGENT, id)).rejects.toThrow(/only while it is a draft/);
    expect(await assetCount()).toBe(before);
  });

  it("refuses an agent that did not make the draft, and another person", async () => {
    const id = await draft();
    const before = await assetCount();
    await expect(store(OTHER_AGENT, id)).rejects.toThrow(/not visible/);
    await expect(storeRenderedAsset(ctx, OTHER_PERSON, { contentBase64: PNG, altText: ALT, postId: id }, { driveSave })).rejects.toThrow(/not visible/);
    expect(await assetCount()).toBe(before);
  });

  // As the owner: an agent has no user id, so only a person's own call shows an owner id that leaks into a company post.
  it("the owner's own personal asset fits their personal posts, and no company post", async () => {
    const { asset } = await store(AGENT, await draft());
    const mediaAssetIds = [asset.id];
    const attached = async (id: string) => (await getPostDetail(ctx, OWNER, id)).media.map((m) => m.assetId);

    await expect(createPostRecord(ctx, OWNER, { body: "Company post", mediaAssetIds })).rejects.toThrow(/Unknown media asset/);
    const company = await createPostRecord(ctx, OWNER, { body: "Company post" });
    await expect(updatePostRecord(ctx, OWNER, { postId: company.id, mediaAssetIds })).rejects.toThrow(/Unknown media asset/);
    expect(await attached(company.id)).toEqual([]);

    const own = await createPostRecord(ctx, OWNER, { body: "Mine", visibility: "personal", mediaAssetIds });
    expect(await attached(own.id)).toEqual(mediaAssetIds);
    for (const viewer of [OWNER, AGENT]) {
      const made = await createPersonalDraftRecord(ctx, viewer, { targetUserId: "user-1", body: "Mine", mediaAssetIds });
      expect(await attached(made.id)).toEqual(mediaAssetIds);
      const later = await createPersonalDraftRecord(ctx, viewer, { targetUserId: "user-1", body: "Mine" });
      await updatePostRecord(ctx, viewer, { postId: later.id, mediaAssetIds });
      expect(await attached(later.id)).toEqual(mediaAssetIds);
    }
  });

  it("update-post by an agent fails when the owner approves between its check and its write", async () => {
    const id = await draft();
    let approved = false;
    const racing = {
      ...ctx,
      db: {
        ...ctx.db,
        execute: async (sql: string, params?: unknown[]) => {
          if (!approved && /UPDATE \S+\.posts\s+SET body/.test(sql)) {
            approved = true;
            await setStatus(id, "approved");
          }
          return ctx.db.execute(sql, params);
        },
      },
    } as PluginContext;
    await expect(updatePostRecord(racing, AGENT, { postId: id, body: "Changed" })).rejects.toThrow(/changed while you were editing/);
    expect(approved).toBe(true);
    expect(await getPost(ctx, "co", id)).toMatchObject({ status: "approved", body: "Leads doubled." });
  });

  it("an agent's edit does not land on a post its owner approved meanwhile", async () => {
    const id = await draft();
    await setStatus(id, "approved");
    expect(await updatePostContent(ctx, "co", id, { body: "Changed", onlyStatus: "draft" })).toBe(0);
    await expect(updatePostRecord(ctx, AGENT, { postId: id, body: "Changed" })).rejects.toThrow();
    expect((await getPost(ctx, "co", id))!.body).toBe("Leads doubled.");
  });

  it("request-review works with the image and leaves the post waiting for its owner", async () => {
    const id = await draft();
    await store(AGENT, id);
    const out = await transitionPost(ctx, AGENT, id, "review");
    expect(out).toMatchObject({ status: "review", scheduledAt: null, publishedAt: null });
    expect(out.media).toHaveLength(1);
    await expect(transitionPost(ctx, AGENT, id, "approved")).rejects.toThrow();
    await expect(transitionPost(ctx, AGENT, id, "scheduled")).rejects.toThrow();
    // No path to an approval (a Reviewer's pass, a policy change) skips the owner.
    for (const actor of [AGENT, OTHER_PERSON]) await expect(completeApproval(ctx, actor, (await getPost(ctx, "co", id))!, "Someone")).rejects.toThrow(/personal post/);
    expect(await statusOf(id)).toBe("review");
    await transitionPost(ctx, OWNER, id, "approved");
    expect(await statusOf(id)).toBe("approved");
  });

  it("with a Reviewer set, a personal post opens no review issue and takes no verdict; a company post still does", async () => {
    const create = vi.fn(async (_input: Record<string, unknown>) => ({ id: "iss-1" }));
    const withReviewer = (reviewerAgentId: string) => ({
      ...ctx,
      state: { ...ctx.state, get: async (key: { namespace?: string; stateKey: string }) => (key.namespace === "pib-cockpit" && key.stateKey === "roles" ? { companyId: "co", operatorAgentId: null, reviewerAgentId, ownerUserId: "user-1", reviewOutward: true, updatedAt: "2026-12-22T00:00:00Z" } : null) },
      projects: { managed: { get: async () => ({ projectId: "proj-social" }) } },
      issues: { create, get: async () => null, update: async () => ({}), createComment: async () => ({}), requestWakeup: async () => ({ queued: true }) },
    }) as unknown as PluginContext;
    const reviewed = withReviewer("rev-1");

    const id = await draft();
    await store(AGENT, id);
    expect((await transitionPost(reviewed, AGENT, id, "review")).status).toBe("review");
    // Under a policy that asks for the Reviewer's pass, "Do reviews now" routes waiting posts: not the owner's own.
    await client.query(`INSERT INTO ${NAMESPACE}.approval_policies (company_id, scope_key, require_reviewer) VALUES ('co', $1, true)`, [scopeKeyOf(null)]);
    try {
      expect(await runReviewsNowRecord(reviewed, OWNER, {})).toMatchObject({ routed: 0, approved: 0 });
    } finally {
      await client.query(`DELETE FROM ${NAMESPACE}.approval_policies`);
    }
    expect(create).not.toHaveBeenCalled();
    // The Reviewer made the draft itself, so it can see it: still no verdict, and nothing is recorded.
    const post = (await getPost(ctx, "co", id))!;
    await expect(recordReviewerVerdict(withReviewer("ag-1"), "co", post, { agentId: "ag-1", verdict: "pass", notes: null })).rejects.toThrow(/no review stage/);
    expect(await statusOf(id)).toBe("review");

    const company = await createPostRecord(ctx, AGENT, { body: "Company post for review" });
    await transitionPost(reviewed, AGENT, company.id, "review");
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0]).toMatchObject({ assigneeAgentId: "rev-1" });
  });

  it("a company post still gets its Drive copy and its library entry", async () => {
    const post = await createPostRecord(ctx, AGENT, { body: "Company post" });
    const out = await store(AGENT, post.id);
    expect(out).toMatchObject({ drive: { ok: true, driveFileId: "drv-1" }, attached: { ok: true, postId: post.id } });
    expect(driveSave).toHaveBeenCalledOnce();
    expect((await listMediaRecord(ctx, AGENT, {})).map((a) => a.id)).toContain(out.asset.id);
  });
});
