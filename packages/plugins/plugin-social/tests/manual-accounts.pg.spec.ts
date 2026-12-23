import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SocialConfig } from "../src/config.js";
import { cockpitSnapshot, socialFlows } from "../src/cockpit.js";
import { deleteDisabledAccount, deleteJunkAccounts, duePostRefs, getPost, scopeSummary, resetFailedDestinations, scheduledPostsWithoutWork, countNotScheduledDue72h } from "../src/db.js";
import { addManualAccountRecord, markDestinationPostedRecord, skipDestinationRecord } from "../src/manual.js";
import { NAMESPACE } from "../src/namespace.js";
import { publishDueJob, publishPost } from "../src/publish.js";
import { deletePostRecord, getPostDetail, listAccountsRecord, type Viewer } from "../src/service.js";
import { defaultReadinessDeps } from "../src/readiness-escalation.js";
import { validatePostRow } from "../src/validate.js";
import { startEmbeddedPg } from "@partnersinbiz/pib-plugin-kit/pg-testing";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const EMBEDDED = fileURLToPath(new URL("../../../db/node_modules/embedded-postgres/dist/index.js", import.meta.url));
// Postgres refuses to start as root (the VPS deploy gate).
const available = process.getuid?.() !== 0 && await import(EMBEDDED).then(() => true, () => false);

it.runIf(Boolean(process.env.SOCIAL_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));

type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>; connect: () => Promise<void>; end: () => Promise<void> };
const viewer: Viewer = { companyId: "co", userId: "u1", agentId: null, runId: null, isAgent: false };
const agent: Viewer = { companyId: "co", userId: null, agentId: "a1", runId: "r1", isAgent: true };
const T = (name: string) => `${NAMESPACE}.${name}`;
const config = { companyId: "co" } as unknown as SocialConfig;

describe.skipIf(!available)("manual accounts: add, publish hand-off, mark as posted (postgres)", () => {
  let client: PgClient;
  let stop: () => Promise<void>;
  let ctx: PluginContext;
  let issues: Array<{ id: string; title: string; originKind: string; originId: string; status: string; assigneeUserId?: string }>;
  let closed: string[];
  let refuseIssues = false;
  const q = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows;
  const dests = async () => q(`SELECT id, account_id, status, external_url, issue_id, result FROM ${T("destinations")} WHERE post_id = 'p1' ORDER BY id`);

  beforeAll(async () => {
    const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (o: Record<string, unknown>) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
    const { pg, dir } = await startEmbeddedPg(EmbeddedPostgres, "social-manual-pg-");
    client = pg.getPgClient();
    await client.connect();
    await client.query(`CREATE SCHEMA ${NAMESPACE}`);
    for (const f of readdirSync(MIGRATIONS).sort()) await client.query(readFileSync(join(MIGRATIONS, f), "utf8"));
    ctx = {
      manifest: { id: "partnersinbiz.social" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      db: {
        namespace: NAMESPACE,
        execute: async (sql: string, params: unknown[] = []) => ({ rowCount: (await client.query(sql, params)).rowCount ?? 0 }),
        query: async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows,
      },
      companies: { get: async () => ({ defaultResponsibleUserId: "owner-1" }) },
      config: { get: async () => ({ timezone: "UTC" }) },
      state: { get: async () => null, set: async () => undefined },
      issues: {
        list: async (f: { originId?: string; status?: string; offset?: number }) => (f.offset ? [] : issues.filter((i) => (!f.originId || i.originId === f.originId) && (!f.status || i.status === f.status))),
        get: async (id: string) => issues.find((i) => i.id === id) ?? null,
        create: async (input: Omit<(typeof issues)[number], "id" | "status">) => {
          if (refuseIssues) throw new Error("the host refused the assignee");
          const issue = { ...input, id: `issue-${issues.length + 1}`, status: "todo" };
          issues.push(issue);
          return issue;
        },
        createComment: async () => undefined,
        update: async (id: string, patch: { status?: string }) => {
          Object.assign(issues.find((i) => i.id === id) ?? {}, patch);
          if (patch.status === "done") closed.push(id);
        },
      },
    } as unknown as PluginContext;
    stop = async () => (await client.end(), await pg.stop(), rmSync(dir, { recursive: true, force: true }));
  }, 90_000);
  afterAll(async () => void (await stop?.()));

  beforeEach(async () => {
    issues = [];
    closed = [];
    await client.query(`DELETE FROM ${T("destinations")}; DELETE FROM ${T("posts")}; DELETE FROM ${T("accounts")}`);
  });

  const job = () => publishDueJob(ctx, async () => undefined);
  async function seedPost(status: string, accountIds: string[]) {
    await client.query(
      `INSERT INTO ${T("posts")} (id, company_id, body, overrides, media, status, scheduled_at, scope, owner_user_id)
       VALUES ('p1', 'co', 'Watch the build', '{}'::jsonb, '[{"url":"https://cdn.example/clip.mp4","kind":"video","mime":"video/mp4"}]'::jsonb, $1, now() - interval '1 minute', 'org', 'u1')`,
      [status],
    );
    for (const [i, accountId] of accountIds.entries()) {
      await client.query(`INSERT INTO ${T("destinations")} (id, company_id, post_id, account_id, status, result) VALUES ($1, 'co', 'p1', $2, 'pending', '{}'::jsonb)`, [`d${i + 1}`, accountId]);
    }
  }

  it("a person adds a manual account; an agent cannot; the same handle is refused twice", async () => {
    const added = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "https://www.tiktok.com/@VeloxMath" });
    expect(added).toMatchObject({ platform: "tiktok", handle: "@VeloxMath", manual: true, belongsTo: "own work" });
    const row = (await q(`SELECT manual, token_enc, status, external_id, secret_ref, scope FROM ${T("accounts")} WHERE id = $1`, [added.id]))[0]!;
    expect(row).toEqual({ manual: true, token_enc: null, status: "connected", external_id: "manual:veloxmath", secret_ref: "manual", scope: "org" });
    await expect(addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" })).rejects.toThrow(/already added/);
    await expect(addManualAccountRecord(ctx, agent, { platform: "tiktok", handle: "@other" })).rejects.toThrow(/person/);
    // The clean-up of token-less leftovers leaves it alone, and it lists as usable.
    expect(await deleteJunkAccounts(ctx, "co")).toBe(0);
    const listed = (await listAccountsRecord(ctx, viewer, {})) as Array<{ id: string; connected: boolean; manual: boolean }>;
    expect(listed.find((a) => a.id === added.id)).toMatchObject({ connected: true, manual: true });
  });

  it("at the publish time the destination waits for a person, the job opens one card, and leaves the post alone", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("scheduled", [id]);
    const post = (await getPost(ctx, "co", "p1"))!;
    expect((await validatePostRow(ctx, "co", post)).problems).toEqual([]);

    expect(await publishPost(ctx, config, "p1")).toEqual({ attempted: 1, published: 0 });
    await job();
    const [d] = await dests();
    expect(d).toMatchObject({ status: "awaiting_manual", issue_id: "issue-1" });
    expect((await getPost(ctx, "co", "p1"))!.status).toBe("publishing");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ title: expect.stringMatching(/^Post by hand: \d{4}-\d\d-\d\d$/), assigneeUserId: "u1" });

    // Nothing is due any more and the post is not failed as "no work left".
    expect(await duePostRefs(ctx)).toEqual([]);
    await client.query(`UPDATE ${T("posts")} SET scheduled_at = now() - interval '10 minutes' WHERE id = 'p1'`);
    expect(await scheduledPostsWithoutWork(ctx)).toEqual([]);

    const detail = await getPostDetail(ctx, viewer, "p1");
    expect(detail.destinations[0]).toMatchObject({ manual: true, status: "awaiting_manual" });
    expect(detail.destinations[0]!.handPost).toEqual({ text: "Watch the build", title: null, firstComment: null, url: "https://www.tiktok.com/upload", prefilled: false, mediaByHand: true });
  });

  it("marking it as posted publishes the post, keeps the link and closes the task", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("scheduled", [id]);
    await job();
    await expect(markDestinationPostedRecord(ctx, agent, { postId: "p1", destinationId: "d1" })).rejects.toThrow(/person/);
    await expect(markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1", url: "http://insecure.example" })).rejects.toThrow(/https/);

    const detail = await markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1", url: "https://www.tiktok.com/@veloxmath/video/123" });
    expect(detail.status).toBe("published");
    expect(detail.destinations[0]).toMatchObject({ status: "published", externalUrl: "https://www.tiktok.com/@veloxmath/video/123", handPost: null });
    const [d] = await dests();
    expect((d!.result as { manual: boolean; by: string })).toMatchObject({ manual: true, by: "u1" });
    expect(closed).toEqual(["issue-1"]);
    await expect(markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1" })).rejects.toThrow(/cannot be marked|already published/);
  });

  it("a post can be hand-posted before its time; it stays scheduled until every destination is out", async () => {
    const a = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@one" });
    const b = await addManualAccountRecord(ctx, viewer, { platform: "instagram", handle: "@two" });
    await seedPost("scheduled", [a.id, b.id]);
    await client.query(`UPDATE ${T("posts")} SET scheduled_at = now() + interval '1 day' WHERE id = 'p1'`);
    expect((await markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1" })).status).toBe("scheduled");
    expect((await markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d2" })).status).toBe("published");
  });

  it("an account with a publishing link cannot be marked by hand unless its publish failed", async () => {
    await client.query(`INSERT INTO ${T("accounts")} (id, company_id, platform, scope, display_name, handle, status, token_enc) VALUES ('afb', 'co', 'facebook', 'org', 'FB', 'page', 'connected', 'enc')`);
    await seedPost("scheduled", ["afb"]);
    await expect(markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1" })).rejects.toThrow(/publishes on its own/);
    await client.query(`UPDATE ${T("destinations")} SET status = 'failed' WHERE id = 'd1'`);
    await client.query(`UPDATE ${T("posts")} SET status = 'failed' WHERE id = 'p1'`);
    expect((await markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1", url: "https://www.facebook.com/page/posts/1" })).status).toBe("published");
  });

  it("the Not scheduled count includes a scheduled post with no destination (PAR-22500)", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("scheduled", []);
    await client.query(`UPDATE ${T("posts")} SET scheduled_at = now() + interval '1 hour'`);
    expect(await countNotScheduledDue72h(ctx, "co", null)).toBe(1);
    await client.query(`INSERT INTO ${T("destinations")} (id, company_id, post_id, account_id, status, result) VALUES ('d1', 'co', 'p1', $1, 'pending', '{}'::jsonb)`, [id]);
    expect(await countNotScheduledDue72h(ctx, "co", null)).toBe(0);
  });

  describe("deleting an account that a post goes to (PAR-22500)", () => {
    const account = (id: string, status: string, token: string | null) =>
      client.query(`INSERT INTO ${T("accounts")} (id, company_id, platform, scope, display_name, handle, status, token_enc) VALUES ($1, 'co', 'facebook', 'org', $1, $1, $2, $3)`, [id, status, token]);
    const link = () => client.query(`INSERT INTO ${T("client_approvals")} (id, company_id, post_id, token_hash, content_hash, snapshot, expires_at) VALUES ('ca1', 'co', 'p1', 'h', 'c', '{}'::jsonb, now() + interval '1 day')`);
    const paths = [
      { name: "a disconnected account", gone: () => account("gone", "disabled", "enc"), remove: () => deleteDisabledAccount(ctx, "co", "gone") },
      { name: "a leftover without a credential", gone: () => account("gone", "connected", null), remove: () => deleteJunkAccounts(ctx, "co") },
    ];
    for (const { name, gone, remove } of paths) {
      for (const status of ["scheduled", "approved"]) {
        it(`${name}: a ${status} post left with no destination is a draft with its time, and its client link is closed`, async () => {
          await gone();
          await seedPost(status, ["gone"]);
          await link();
          expect(await remove()).toBe(1);
          expect(await dests()).toEqual([]);
          const post = (await getPost(ctx, "co", "p1"))!;
          expect(post.status).toBe("draft");
          expect(post.scheduled_at).not.toBeNull();
          expect(await q(`SELECT status FROM ${T("client_approvals")}`)).toEqual([{ status: "superseded" }]);
        });
      }

      it(`${name}: a post that keeps another destination stays scheduled`, async () => {
        await gone();
        await account("stays", "connected", "enc");
        await seedPost("scheduled", ["gone", "stays"]);
        expect(await remove()).toBe(1);
        expect((await getPost(ctx, "co", "p1"))!.status).toBe("scheduled");
      });
    }

    it("the draft it leaves is stamped, so a TikTok consent from before no longer counts (PAR-22506)", async () => {
      await client.query(`INSERT INTO ${T("accounts")} (id, company_id, platform, scope, display_name, handle, status, token_enc) VALUES ('gone', 'co', 'tiktok', 'org', 'TT', 'tt', 'disabled', 'enc')`);
      await seedPost("approved", ["gone"]);
      expect((await getPost(ctx, "co", "p1"))!.drafted_at).toBeNull();
      expect(await deleteDisabledAccount(ctx, "co", "gone")).toBe(1);
      expect(await getPost(ctx, "co", "p1")).toMatchObject({ status: "draft", drafted_at: expect.any(Date) });
    });

    it("an account that cannot be deleted changes no post", async () => {
      await account("gone", "connected", "enc");
      await seedPost("scheduled", ["gone"]);
      expect(await deleteDisabledAccount(ctx, "co", "gone")).toBe(0);
      expect((await getPost(ctx, "co", "p1"))!.status).toBe("scheduled");
    });
  });

  it("a stored scheduled post with no destination counts as scheduled nowhere, and the readiness check picks it up (PAR-22500)", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("scheduled", []);
    await client.query(`UPDATE ${T("posts")} SET scheduled_at = now() + interval '1 hour'`);
    const cockpitCtx = { ...ctx, state: { get: async () => null, set: async () => undefined } } as unknown as PluginContext;
    const read = async () => ({
      crmTile: Number((await scopeSummary(ctx, "co", null)).scheduled_week),
      kpi: (await cockpitSnapshot(cockpitCtx, "co")).kpis.find((k) => k.key === "posts_scheduled_7d")?.raw,
      flow: (await socialFlows(cockpitCtx, "co")).find((f) => f.stage === "social.scheduled")?.count,
      readiness: (await defaultReadinessDeps.forwardPosts(ctx, "co", new Date())).map((p) => [p.id, p.noDestination]),
      one: (await defaultReadinessDeps.post(ctx, "co", "p1"))!.noDestination,
    });
    expect(await read()).toEqual({ crmTile: 0, kpi: 0, flow: 0, readiness: [["p1", true]], one: true });
    await client.query(`INSERT INTO ${T("destinations")} (id, company_id, post_id, account_id, status, result) VALUES ('d1', 'co', 'p1', $1, 'pending', '{}'::jsonb)`, [id]);
    expect(await read()).toEqual({ crmTile: 1, kpi: 1, flow: 1, readiness: [], one: false });
  });

  it("skipping keeps the copy with who, when and why: nothing is recorded as failed and the task closes", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("scheduled", [id]);
    await job();
    const detail = await skipDestinationRecord(ctx, viewer, { postId: "p1", destinationId: "d1", reason: "Not needed" });
    // It was the only destination: nothing went out, so the post is back to approved, and archived.
    expect(detail.status).toBe("approved");
    expect(detail.destinations).toHaveLength(1);
    expect(detail.destinations[0]).toMatchObject({ status: "skipped", handPost: null, skipped: { by: { kind: "person", id: "u1" }, reason: "Not needed" } });
    expect((await getPost(ctx, "co", "p1"))!.archived_at).not.toBeNull();
    expect(issues).toHaveLength(1);
    expect(closed).toEqual(["issue-1"]);
    await expect(skipDestinationRecord(ctx, viewer, { postId: "p1", destinationId: "d1", reason: "Not needed" })).rejects.toThrow(/Only a destination that waits/);
  });

  it("skipping beside a published destination leaves the post published, and a retry cannot bring the skip back", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await client.query(`INSERT INTO ${T("accounts")} (id, company_id, platform, scope, display_name, handle, status, token_enc) VALUES ('afb', 'co', 'facebook', 'org', 'FB', 'page', 'connected', 'enc')`);
    await seedPost("publishing", [id, "afb"]);
    await client.query(`UPDATE ${T("destinations")} SET status = 'published', published_at = now() WHERE id = 'd2'`);
    await publishPost(ctx, config, "p1");
    expect((await skipDestinationRecord(ctx, viewer, { postId: "p1", destinationId: "d1", reason: "Not needed" })).status).toBe("published");
    expect(await resetFailedDestinations(ctx, "co", "p1")).toBe(0);
    expect((await dests())[0]).toMatchObject({ id: "d1", status: "skipped" });
  });

  it("a destination that waits again gets a live task, never the id of an old issue", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("scheduled", [id]);
    // It failed once for another reason and carries that failure issue's id; then it was reset for a retry.
    await client.query(`UPDATE ${T("destinations")} SET issue_id = 'old-failure-issue' WHERE id = 'd1'`);
    await job();
    const [d] = await dests();
    expect(d).toMatchObject({ status: "awaiting_manual", issue_id: "issue-1" });
    await markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1" });
    expect(closed).toEqual(["issue-1"]);
  });

  it("a card that could not be opened is opened by a later job run", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("scheduled", [id]);
    refuseIssues = true;
    await job();
    refuseIssues = false;
    expect((await dests())[0]).toMatchObject({ status: "awaiting_manual", issue_id: null });
    await job();
    expect((await dests())[0]).toMatchObject({ status: "awaiting_manual", issue_id: "issue-1" });
  });

  it("a published part blocks deleting the post; a hand-post panel is only given where a person can act", async () => {
    const a = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@one" });
    await client.query(`INSERT INTO ${T("accounts")} (id, company_id, platform, scope, display_name, handle, status, token_enc) VALUES ('afb', 'co', 'facebook', 'org', 'FB', 'page', 'connected', 'enc')`);
    await seedPost("approved", [a.id, "afb"]);
    const before = await getPostDetail(ctx, viewer, "p1");
    expect(before.destinations.map((d) => Boolean(d.handPost))).toEqual([true, false]);
    await markDestinationPostedRecord(ctx, viewer, { postId: "p1", destinationId: "d1" });
    await expect(deletePostRecord(ctx, viewer, "p1")).rejects.toThrow(/already published/);
  });

  it("a switched-off manual account blocks validation like a disconnected one", async () => {
    const { id } = await addManualAccountRecord(ctx, viewer, { platform: "tiktok", handle: "@veloxmath" });
    await seedPost("approved", [id]);
    await client.query(`UPDATE ${T("accounts")} SET status = 'disabled' WHERE id = $1`, [id]);
    const check = await validatePostRow(ctx, "co", (await getPost(ctx, "co", "p1"))!);
    expect(check.problems.join(" ")).toMatch(/disconnected/);
  });
});
