import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { startEmbeddedPg } from "@partnersinbiz/pib-plugin-kit/pg-testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELEGATE_STATE } from "../src/approval-delegate.js";
import { reusedMedia } from "../src/approval-flow.js";
import { cadenceView } from "../src/cadence-record.js";
import { normalizeCadence } from "../src/cadence.js";
import { runCalendarCheck } from "../src/calendar-check.js";
import { claimDestinations, countNotScheduledDue72h, deleteDisabledAccount, duePostRefs, getPost, listSkippedPosts, publishedDestinationsForMetrics, setPostStatus, skipAwaitingDestination } from "../src/db.js";
import { markDestinationPostedRecord, skipDestinationRecord } from "../src/manual.js";
import { myApproveAction } from "../src/my-social.js";
import { NAMESPACE } from "../src/namespace.js";
import { publishDueJob } from "../src/publish.js";
import { defaultReadinessDeps } from "../src/readiness-escalation.js";
import { archivePostRecord, attachDestination, detachDestination, getPostDetail, markPostPostedRecord, postAnalyticsRecord, retryPostRecord, skippedPostsRecord, transitionPost, updatePostRecord, type Viewer } from "../src/service.js";
import { samePostOnAccounts, validatePostRow } from "../src/validate.js";

/** PAR-22481: a copy that waits to be posted by hand can be skipped, and the post settles without it. */
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const EMBEDDED = fileURLToPath(new URL("../../../db/node_modules/embedded-postgres/dist/index.js", import.meta.url));
const available = process.getuid?.() !== 0 && await import(EMBEDDED).then(() => true, () => false);

it.runIf(Boolean(process.env.SOCIAL_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));

type Row = Record<string, unknown>;
type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>; connect: () => Promise<void>; end: () => Promise<void> };
const T = (name: string) => `${NAMESPACE}.${name}`;
const person: Viewer = { companyId: "co", userId: "u1", agentId: null, runId: null, isAgent: false };
const agent: Viewer = { companyId: "co", userId: null, agentId: "a1", runId: "r1", isAgent: true };
const limited: Viewer = { ...person, userId: "u2", own: { companies: new Set(["c1"]), contacts: new Set() } };
const DAY = 86_400_000;
const PUBLISHED_AT = "2026-12-11T07:00:00.000Z";
const BODY = "Watch the whole build from start to finish";
const isArchive = (sql: string) => /SET status = 'approved', archived_at = now\(\)/.test(sql);
const isCopyOutcome = (sql: string) => sql.includes("claim_token = NULL") && sql.includes("status <> 'published'");

interface SeedCopy { id: string; account: string; status: string; at?: string }
interface SeedPost { status?: string; client?: string; owner?: string; author?: string; at?: Date; body?: string; media?: string }

describe.skipIf(!available)("skip a copy that waits to be posted by hand (postgres)", () => {
  let client: PgClient;
  let stop: () => Promise<void>;
  let ctx: PluginContext;
  let state: Map<string, unknown>;
  let closed: string[];
  let created: Array<{ title: string; description: string }>;
  /** Runs once, right before the first statement that matches: that is how two calls are interleaved. */
  let before: { match: (sql: string) => boolean; run: () => Promise<unknown> } | null;
  const key = (k: { scopeId?: string; namespace?: string; stateKey: string }) => [k.scopeId, k.namespace, k.stateKey].join("|");
  const q = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows;
  const copy = async (id: string) => (await q(`SELECT * FROM ${T("destinations")} WHERE id = $1`, [id]))[0]!;
  const row = async (id = "p1") => (await getPost(ctx, "co", id))!;

  beforeAll(async () => {
    const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (o: Row) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
    const { pg, dir } = await startEmbeddedPg(EmbeddedPostgres, "social-skip-pg-");
    client = pg.getPgClient();
    await client.connect();
    await client.query(`CREATE SCHEMA ${NAMESPACE}`);
    for (const f of readdirSync(MIGRATIONS).sort()) await client.query(readFileSync(join(MIGRATIONS, f), "utf8"));
    ctx = {
      manifest: { id: "partnersinbiz.social" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      db: {
        namespace: NAMESPACE,
        execute: async (sql: string, params: unknown[] = []) => {
          if (before?.match(sql)) {
            const { run } = before;
            before = null;
            await run();
          }
          return { rowCount: (await client.query(sql, params)).rowCount ?? 0 };
        },
        query: async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows,
      },
      state: { get: async (k: never) => state.get(key(k)) ?? null, set: async (k: never, v: unknown) => void state.set(key(k), v) },
      config: { get: async () => ({ timezone: "UTC" }) },
      companies: { get: async () => ({ defaultResponsibleUserId: "owner-1", issuePrefix: "CO" }) },
      agents: { get: async () => null, list: async () => [] },
      issues: {
        list: async () => [],
        get: async (id: string) => (id.startsWith("card-") ? { id, originId: `post-by-hand:${id}`, status: closed.includes(id) ? "done" : "todo" } : null),
        create: async (input: { title: string; description: string }) => (created.push(input), { id: `issue-${created.length}` }),
        createComment: async () => undefined,
        update: async (id: string, patch: { status?: string }) => void (patch.status === "done" && closed.push(id)),
      },
    } as unknown as PluginContext;
    stop = async () => (await client.end(), await pg.stop(), rmSync(dir, { recursive: true, force: true }));
  }, 90_000);
  afterAll(async () => void (await stop?.()));

  beforeEach(async () => {
    state = new Map();
    closed = [];
    created = [];
    before = null;
    await client.query(`DELETE FROM ${T("destinations")}; DELETE FROM ${T("posts")}; DELETE FROM ${T("accounts")}`);
    await client.query(
      `INSERT INTO ${T("accounts")} (id, company_id, platform, scope, display_name, handle, status, token_enc, manual) VALUES
        ('fb', 'co', 'facebook', 'org', 'FB', 'page', 'connected', 'enc', false),
        ('ig', 'co', 'instagram', 'org', 'IG', 'pib', 'connected', 'enc', false),
        ('li', 'co', 'linkedin', 'org', 'LI', 'peet', 'connected', NULL, true)`,
    );
  });

  async function seed(id: string, copies: SeedCopy[], post: SeedPost = {}) {
    const media = post.media ? [{ url: post.media, kind: "image", mime: "image/png" }] : [];
    await client.query(
      `INSERT INTO ${T("posts")} (id, company_id, body, overrides, media, status, scheduled_at, scope, owner_user_id, created_by_agent_id, client_kind, client_ref, client_name)
       VALUES ($1, 'co', $2, '{}'::jsonb, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [id, post.body ?? BODY, JSON.stringify(media), post.status ?? "publishing", (post.at ?? new Date(Date.now() - 600_000)).toISOString(), post.owner ? "personal" : "org", post.owner ?? "u1", post.author ?? null, post.client ? "company" : null, post.client ?? null],
    );
    for (const c of copies) {
      await client.query(
        `INSERT INTO ${T("destinations")} (id, company_id, post_id, account_id, status, published_at, issue_id, result) VALUES ($1, 'co', $2, $3, $4, $5, $6, '{}'::jsonb)`,
        [c.id, id, c.account, c.status, c.at ?? null, c.status === "awaiting_manual" ? `card-${c.id}` : null],
      );
    }
  }
  const waiting = (id = "d1"): SeedCopy => ({ id, account: "li", status: "awaiting_manual" });
  const skip = (viewer: Viewer, over: Row = {}) => skipDestinationRecord(ctx, viewer, { postId: "p1", destinationId: "d1", reason: "Not needed any more", ...over });
  const job = () => publishDueJob(ctx, async () => undefined);
  /** The process stopped after the skip was stored and before the post settled. */
  const skipOnly = (id = "d1") => skipAwaitingDestination(ctx, { companyId: "co", postId: "p1", destinationId: id, by: { kind: "agent", id: "a1" }, reason: "stopped here" });

  describe("the Skipped filter (PAR-22482)", () => {
    const skipped = async (viewer: Viewer, params: Row = {}) => (await skippedPostsRecord(ctx, viewer, params)).map((p) => p.id).sort();

    it("keeps an archived post reachable until it is marked as posted", async () => {
      await seed("p1", [waiting()]);
      await skip(person);
      expect((await row()).archived_at).not.toBeNull();
      expect(await skipped(person)).toEqual(["p1"]);
      expect((await getPostDetail(ctx, person, "p1")).destinations[0]!.status).toBe("skipped");
      await markDestinationPostedRecord(ctx, person, { postId: "p1", destinationId: "d1" });
      expect(await skipped(person)).toEqual([]);
      expect((await row()).archived_at).toBeNull();
    });

    it("reads the copies of all listed posts in one query", async () => {
      for (const n of [1, 2, 3]) await seed(`s${n}`, [{ id: `c${n}`, account: "li", status: "skipped" }]);
      const query = vi.spyOn(ctx.db, "query");
      const posts = await skippedPostsRecord(ctx, person, {});
      const reads = query.mock.calls.filter(([sql]) => /FROM \S+destinations WHERE/.test(sql) && !sql.includes("sd."));
      query.mockRestore();
      expect(posts.map((p) => p.destinations.map((d) => d.id)).sort()).toEqual([["c1"], ["c2"], ["c3"]]);
      expect(reads).toHaveLength(1);
    });

    it("shows My Social only the owner's own, and the company page no personal post", async () => {
      await seed("org", [{ id: "o", account: "li", status: "skipped" }]);
      await seed("mine", [{ id: "m", account: "li", status: "skipped" }], { owner: "u1" });
      await seed("theirs", [{ id: "t", account: "li", status: "skipped" }], { owner: "u2" });
      await seed("client", [{ id: "c", account: "li", status: "skipped" }], { client: "c1" });
      await seed("none", [waiting("w")]);
      expect(await skipped(person, { space: "me" })).toEqual(["mine"]);
      expect(await skipped(person)).toEqual(["org"]);
      await expect(skipped(agent, { space: "me" })).rejects.toThrow();
      const ids = async (client: string) => (await listSkippedPosts(ctx, "co", { kind: "company", id: client })).map((p) => p.id);
      expect(await ids("c1")).toEqual(["client"]);
      expect(await ids("c2")).toEqual([]);
    });
  });

  describe("an archived post is never published while hidden (PAR-22482)", () => {
    const skippedAway = async () => {
      await seed("p1", [waiting()]);
      await skip(person);
      expect(await row()).toMatchObject({ status: "approved" });
      expect((await row()).archived_at).not.toBeNull();
    };
    const due = () => new Date(Date.now() - 60_000).toISOString();

    it("attach on the archived post brings it back, and it is scheduled in sight", async () => {
      await skippedAway();
      await attachDestination(ctx, person, { postId: "p1", accountId: "fb" });
      expect((await row()).archived_at).toBeNull();
      expect(await setPostStatus(ctx, "co", "p1", ["approved"], "scheduled", due())).toBe(true);
      expect((await duePostRefs(ctx)).map((p) => p.id)).toEqual(["p1"]);
      expect(await row()).toMatchObject({ status: "scheduled", archived_at: null });
    });

    it("back to draft brings it back; update-post that adds a copy does too", async () => {
      await skippedAway();
      await transitionPost(ctx, person, "p1", "draft");
      expect(await row()).toMatchObject({ status: "draft", archived_at: null });
      await client.query(`UPDATE ${T("posts")} SET archived_at = now()`);
      // Only the skipped account ticked: no copy is added, so nothing changes.
      await updatePostRecord(ctx, person, { postId: "p1", accountIds: ["li"] });
      expect((await row()).archived_at).not.toBeNull();
      await updatePostRecord(ctx, person, { postId: "p1", accountIds: ["li", "fb"] });
      expect((await row()).archived_at).toBeNull();
    });

    it("a refused attach leaves it archived", async () => {
      await skippedAway();
      await expect(attachDestination(ctx, person, { postId: "p1", accountId: "li" })).rejects.toThrow(/was skipped/);
      expect((await row()).archived_at).not.toBeNull();
    });

    it("a post archived by hand with a live copy comes back when it is scheduled or retried", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "pending" }], { status: "approved" });
      await archivePostRecord(ctx, person, { postId: "p1" });
      await setPostStatus(ctx, "co", "p1", ["approved"], "scheduled", due());
      expect(await row()).toMatchObject({ status: "scheduled", archived_at: null });

      await seed("p2", [{ id: "f2", account: "fb", status: "failed" }], { status: "failed", owner: "u1" });
      await archivePostRecord(ctx, person, { postId: "p2" });
      await retryPostRecord(ctx, person, "p2");
      expect(await row("p2")).toMatchObject({ status: "publishing", archived_at: null });
    });
  });

  describe("skip and settle", () => {
    it("Facebook and Instagram published + LinkedIn skipped = published, on the date of the copies", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "published", at: "2026-12-11T07:05:00.000Z" }, { id: "i", account: "ig", status: "published", at: PUBLISHED_AT }, waiting()]);
      const detail = await skip(agent);
      expect(detail.status).toBe("published");
      const post = await row();
      expect(new Date(String(post.published_at)).toISOString()).toBe(PUBLISHED_AT);
      expect(post.archived_at).toBeNull();
      expect(closed).toEqual(["card-d1"]);
      expect(created).toEqual([]);
    });

    it("failed + skipped = failed, and the count leaves the skipped copy out", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "failed" }, waiting()]);
      expect((await skip(person)).status).toBe("failed");
      expect((await row()).error).toBe("1 of 1 destinations were not published");
    });

    it("stores who, when and why, for a person and for an agent", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "published", at: PUBLISHED_AT }, waiting()]);
      const byAgent = (await skip(agent, { reason: "  Old news  " })).destinations.find((d) => d.id === "d1")!;
      expect(byAgent).toMatchObject({ status: "skipped", handPost: null, skipped: { by: { kind: "agent", id: "a1" }, reason: "Old news" } });
      expect(Math.abs(Date.now() - Date.parse(byAgent.skipped!.at!))).toBeLessThan(60_000);
      await seed("p2", [{ id: "d2", account: "li", status: "awaiting_manual" }]);
      await skip(person, { postId: "p2", destinationId: "d2", reason: "Campaign over" });
      expect(await copy("d2")).toMatchObject({ status: "skipped", skipped_by_kind: "person", skipped_by_id: "u1", skip_reason: "Campaign over" });
    });

    it("a person and an agent give a reason of 3 to 500 characters; nothing changes without one", async () => {
      await seed("p1", [waiting()]);
      for (const reason of [undefined, "", "  ", "ab", "x".repeat(501)]) await expect(skip(agent, { reason })).rejects.toThrow(/reason/);
      for (const reason of [undefined, "", "  ", "ab", "x".repeat(501)]) await expect(skip(person, { reason })).rejects.toThrow(/reason/);
      expect((await copy("d1")).status).toBe("awaiting_manual");
    });

    it("the only copy skipped: approved and archived, nothing is sent, no check lists it", async () => {
      await seed("p1", [waiting()]);
      expect((await skip(agent)).status).toBe("approved");
      expect((await row()).archived_at).not.toBeNull();
      expect(await duePostRefs(ctx)).toEqual([]);
      expect(await job()).toMatchObject({ posts: 0, attempted: 0, published: 0 });
      expect((await row()).status).toBe("approved");
      // Even with its time still ahead, readiness does not chase it; and the calendar check reports no missed slot.
      await runCalendarCheck(ctx, "co", new Date(`${new Date().toISOString().slice(0, 10)}T23:00:00Z`));
      expect(created).toEqual([]);
      await client.query(`UPDATE ${T("posts")} SET scheduled_at = now() + interval '5 hours'`);
      expect(await defaultReadinessDeps.forwardPosts(ctx, "co", new Date())).toEqual([]);
      // Control: the same post, not archived, is listed.
      await client.query(`UPDATE ${T("posts")} SET archived_at = NULL`);
      expect(await defaultReadinessDeps.forwardPosts(ctx, "co", new Date())).toHaveLength(1);
    });
  });

  describe("access", () => {
    it("an agent is refused on a personal post it drafted itself; the owner may skip it", async () => {
      await seed("p1", [waiting()], { owner: "u1", author: "a1" });
      await expect(skip(agent)).rejects.toThrow(/personal post/);
      expect((await copy("d1")).status).toBe("awaiting_manual");
      expect((await skip(person)).status).toBe("approved");
    });

    it("a copy of another client's post is refused, also under a post the caller may use", async () => {
      await seed("p1", [{ id: "mine", account: "li", status: "awaiting_manual" }], { client: "c1" });
      await seed("p2", [{ id: "other", account: "li", status: "awaiting_manual" }], { client: "c2" });
      await expect(skip(agent, { postId: "p1", destinationId: "other" })).rejects.toThrow(/not on this post/);
      // The statement itself holds the rule too, not only the check before it.
      expect(await skipAwaitingDestination(ctx, { companyId: "co", postId: "p1", destinationId: "other", by: { kind: "agent", id: "a1" }, reason: "nope" })).toBe(false);
      await expect(skip({ ...agent, companyId: "co2" }, { postId: "p2", destinationId: "other" })).rejects.toThrow();
      expect((await copy("other")).status).toBe("awaiting_manual");
    });

    it("a caller limited to his own companies is refused outside them", async () => {
      await seed("p1", [{ id: "mine", account: "li", status: "awaiting_manual" }], { client: "c1" });
      await seed("p2", [{ id: "other", account: "li", status: "awaiting_manual" }], { client: "c2" });
      await expect(skip(limited, { postId: "p2", destinationId: "other" })).rejects.toThrow();
      await expect(skip({ ...agent, own: limited.own }, { postId: "p2", destinationId: "other" })).rejects.toThrow();
      expect((await copy("other")).status).toBe("awaiting_manual");
      await skip(limited, { destinationId: "mine" });
      expect((await copy("mine")).status).toBe("skipped");
    });

    it("the delegated approver may skip and detach on another agent's post, and still cannot edit it", async () => {
      state.set(key(DELEGATE_STATE("co")), { "company:c1": { agentId: "a1", setBy: "u1", setAt: "2026-12-01T00:00:00Z" } });
      await seed("p1", [{ id: "f", account: "fb", status: "failed" }, waiting()], { client: "c1", author: "a2" });
      await seed("p2", [{ id: "f2", account: "fb", status: "pending" }], { client: "c1", author: "a2", status: "draft" });
      await skip(agent);
      expect((await copy("d1")).status).toBe("skipped");
      await detachDestination(ctx, agent, { postId: "p1", accountId: "fb" });
      expect(await copy("f")).toBeUndefined();
      await expect(updatePostRecord(ctx, agent, { postId: "p2", body: "Changed" })).rejects.toThrow(/delegated approver/);
    });
  });

  describe("stopped halfway and races", () => {
    it("stopped between the skip and the settle: the next publish-due run settles both cases", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "published", at: PUBLISHED_AT }, waiting()]);
      await skipOnly();
      expect((await row()).status).toBe("publishing");
      await job();
      expect((await row()).status).toBe("published");
      expect(new Date(String((await row()).published_at)).toISOString()).toBe(PUBLISHED_AT);

      await client.query(`DELETE FROM ${T("destinations")}; DELETE FROM ${T("posts")}`);
      await seed("p1", [waiting()]);
      await skipOnly();
      await job();
      expect(await row()).toMatchObject({ status: "approved", error: null });
      expect((await row()).archived_at).not.toBeNull();
    });

    for (const [name, settle] of [["the skip", () => skip(agent)], ["publish-due", async () => (await skipOnly(), await job())]] as const) {
      it(`a mark that lands between "all skipped" and the archive of ${name} wins`, async () => {
        await seed("p1", [waiting()]);
        let ran = false;
        // Only the copy is written here: the mark has not settled the post yet when the archive runs.
        before = { match: isArchive, run: async () => { ran = true; await q(`UPDATE ${T("destinations")} SET status = 'published', published_at = now(), skipped_at = NULL, skipped_by_kind = NULL WHERE id = 'd1'`); } };
        await settle();
        expect(ran).toBe(true);
        expect(await row()).toMatchObject({ status: "published", archived_at: null });
      });
    }

    it("the whole mark runs in that gap: published and not archived", async () => {
      await seed("p1", [waiting()]);
      let marked: string | null = null;
      before = { match: isArchive, run: async () => { marked = (await markDestinationPostedRecord(ctx, person, { postId: "p1", destinationId: "d1" })).status; } };
      await skip(agent);
      expect(marked).toBe("published");
      expect(await row()).toMatchObject({ status: "published", archived_at: null });
    });

    it("a mark that read the post before the skip archived it still brings the post back", async () => {
      await seed("p1", [waiting()]);
      let archivedInBetween: unknown = null;
      before = { match: isCopyOutcome, run: async () => { await skip(agent); archivedInBetween = (await row()).archived_at; } };
      await markDestinationPostedRecord(ctx, person, { postId: "p1", destinationId: "d1" });
      expect(archivedInBetween).not.toBeNull();
      expect(await row()).toMatchObject({ status: "published", archived_at: null });
      expect(await copy("d1")).toMatchObject({ status: "published", skipped_at: null, skipped_by_kind: null, skip_reason: null });
    });
  });

  describe("a skipped copy on a live post is not counted", () => {
    const soon = () => new Date(Date.now() + 2 * 3_600_000);
    /** p1 is live on Facebook; its LinkedIn copy is `status`. */
    const live = (status: string, post: SeedPost = {}) => seed("p1", [{ id: "f", account: "fb", status: "pending" }, { id: "d1", account: "li", status }], { status: "scheduled", at: soon(), ...post });

    for (const [status, twice] of [["skipped", false], ["pending", true]] as const) {
      it(`calendar check: a ${status} copy ${twice ? "is" : "is not"} a double post`, async () => {
        await live(status);
        await seed("p2", [{ id: "x", account: "li", status: "pending" }], { status: "scheduled", at: soon() });
        await runCalendarCheck(ctx, "co", new Date(`${new Date().toISOString().slice(0, 10)}T23:00:00Z`));
        expect(created).toHaveLength(1);
        expect(created[0]!.description.includes("Will publish twice")).toBe(twice);
      });

      it(`samePostOnAccounts: a ${status} copy ${twice ? "is" : "is not"} the same post, on either side`, async () => {
        await live(status);
        await seed("p2", [{ id: "x", account: "li", status: "pending" }], { status: "scheduled", at: soon() });
        expect(await samePostOnAccounts(ctx, "co", await row("p2"))).toHaveLength(twice ? 1 : 0);
        expect(await samePostOnAccounts(ctx, "co", await row("p1"))).toHaveLength(twice ? 1 : 0);
      });

      it(`reused media: a ${status} copy ${twice ? "counts" : "does not count"}, on either side`, async () => {
        const media = "https://cdn.example/a.png";
        await live(status, { media });
        await seed("p2", [{ id: "x", account: "li", status: "pending" }], { status: "scheduled", at: soon(), media });
        expect(await reusedMedia(ctx, "co", await row("p2"))).toHaveLength(twice ? 1 : 0);
        expect(await reusedMedia(ctx, "co", await row("p1"))).toHaveLength(twice ? 1 : 0);
      });
    }

    it("cadence record: the slot of a skipped copy is free again", async () => {
      // Tomorrow, so the day is whole whatever time the test runs.
      const at = new Date(`${new Date(Date.now() + DAY).toISOString().slice(0, 10)}T10:00:00Z`);
      await live("skipped", { at });
      const cadence = normalizeCadence({ postsPerDay: 1, accountIds: ["li"], lookaheadDays: 2 }, "u1");
      const free = async () => (await cadenceView(ctx, "co", null, cadence)).days.find((d) => d.day === at.toISOString().slice(0, 10))?.free.length ?? 0;
      expect(await free()).toBe(1);
      await client.query(`UPDATE ${T("destinations")} SET status = 'pending' WHERE id = 'd1'`);
      expect(await free()).toBe(0);
    });

    it("readiness and validation: the account of a skipped copy is not checked; no live copy is no destination", async () => {
      await client.query(`UPDATE ${T("accounts")} SET status = 'needs_reconnect' WHERE id = 'li'`);
      await live("skipped", { status: "approved" });
      expect(await defaultReadinessDeps.facts(ctx, "co", "p1")).toMatchObject({ destinationCount: 1, destinationProblems: [] });
      expect((await validatePostRow(ctx, "co", await row())).problems).toEqual([]);
      await client.query(`UPDATE ${T("destinations")} SET status = 'pending' WHERE id = 'd1'`);
      expect((await defaultReadinessDeps.facts(ctx, "co", "p1")).destinationProblems).toHaveLength(1);
      expect((await validatePostRow(ctx, "co", await row())).problems).toHaveLength(1);
      await client.query(`UPDATE ${T("destinations")} SET status = 'skipped'`);
      expect((await validatePostRow(ctx, "co", await row())).problems.join()).toMatch(/Attach at least one destination account/);
    });

    it("analytics: a skipped copy is not measurable, and says why; metrics and claims never take it", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "published", at: PUBLISHED_AT }, { id: "d1", account: "li", status: "skipped" }], { status: "published" });
      const text = JSON.stringify(await postAnalyticsRecord(ctx, person, { postId: "p1" }));
      expect(text).toContain("skipped, not posted");
      expect((await publishedDestinationsForMetrics(ctx)).map((d) => (d as { id: string }).id)).not.toContain("d1");
      expect((await claimDestinations(ctx, "p1", "tok")).length).toBe(0);
    });
  });

  describe("other actions leave a skipped copy skipped", () => {
    it("update-post saves with a skipped account ticked; the attach action refuses it", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "failed" }, { id: "d1", account: "li", status: "skipped" }], { status: "draft" });
      const saved = await updatePostRecord(ctx, person, { postId: "p1", body: "A new text", accountIds: ["fb", "li"] });
      expect(saved.body).toBe("A new text");
      expect((await copy("d1")).status).toBe("skipped");
      await expect(attachDestination(ctx, person, { postId: "p1", accountId: "li" })).rejects.toThrow(/LI was skipped/);
      expect((await copy("d1")).status).toBe("skipped");
    });

    it("detach takes neither a waiting nor a skipped copy", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "failed" }, waiting()]);
      await expect(detachDestination(ctx, person, { postId: "p1", accountId: "li" })).rejects.toThrow(/skip-destination, destinationId d1/);
      expect((await copy("d1")).status).toBe("awaiting_manual");
      await skip(person);
      await expect(detachDestination(ctx, person, { postId: "p1", accountId: "li" })).rejects.toThrow(/Only pending or failed/);
      expect((await copy("d1")).status).toBe("skipped");
    });

    const scheduledWith = (account: string) =>
      seed("p1", [{ id: "f", account, status: "pending" }, { id: "d1", account: "li", status: "skipped" }], { status: "scheduled", at: new Date(Date.now() + DAY) });

    it("a post whose only copy left is skipped has no destination: detach and account deletion put it back to draft", async () => {
      await scheduledWith("fb");
      expect(await countNotScheduledDue72h(ctx, "co", null)).toBe(0);
      await detachDestination(ctx, person, { postId: "p1", accountId: "fb" });
      expect((await row()).status).toBe("draft");
      expect((await copy("d1")).status).toBe("skipped");

      await client.query(`DELETE FROM ${T("posts")}; UPDATE ${T("accounts")} SET status = 'disabled' WHERE id = 'ig'`);
      await scheduledWith("ig");
      expect(await deleteDisabledAccount(ctx, "co", "ig")).toBe(1);
      expect((await row()).status).toBe("draft");
    });

    it("a stored scheduled post with only a skipped copy counts as not scheduled", async () => {
      await seed("p1", [{ id: "d1", account: "li", status: "skipped" }], { status: "scheduled", at: new Date(Date.now() + DAY) });
      expect(await countNotScheduledDue72h(ctx, "co", null)).toBe(1);
      expect((await defaultReadinessDeps.forwardPosts(ctx, "co", new Date())).map((p) => [p.id, p.noDestination])).toEqual([["p1", true]]);
      expect((await defaultReadinessDeps.post(ctx, "co", "p1"))!.noDestination).toBe(true);
    });

    it("the owner cannot schedule a personal draft with only a skipped copy", async () => {
      await seed("p1", [{ id: "d1", account: "li", status: "skipped" }], { status: "draft", owner: "u1", at: new Date(Date.now() + DAY) });
      await expect(myApproveAction(ctx, person, { postId: "p1", mode: "schedule" })).rejects.toThrow(/Pick at least one account/);
      expect((await row()).status).toBe("draft");
    });

    it("retry resets only the failed copy", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "failed" }, { id: "d1", account: "li", status: "skipped" }], { status: "failed", owner: "u1" });
      expect((await retryPostRecord(ctx, person, "p1")).reset).toBe(1);
      expect((await copy("f")).status).toBe("pending");
      expect((await copy("d1")).status).toBe("skipped");
    });

    it("marking the whole post as posted leaves the skipped copy alone", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "failed" }, { id: "d1", account: "li", status: "skipped" }], { status: "failed" });
      await markPostPostedRecord(ctx, person, { postId: "p1" });
      expect((await copy("f")).status).toBe("published");
      expect((await copy("d1")).status).toBe("skipped");
      expect((await row()).status).toBe("published");
    });

    it("a person can still mark a skipped copy as posted, also when the account now publishes on its own", async () => {
      await seed("p1", [waiting()]);
      await skip(agent);
      await client.query(`UPDATE ${T("accounts")} SET manual = false, token_enc = 'enc' WHERE id = 'li'`);
      await expect(markDestinationPostedRecord(ctx, agent, { postId: "p1", destinationId: "d1" })).rejects.toThrow(/person/);
      expect((await markDestinationPostedRecord(ctx, person, { postId: "p1", destinationId: "d1" })).status).toBe("published");
      expect((await row()).archived_at).toBeNull();
      expect((await getPostDetail(ctx, person, "p1")).destinations[0]).toMatchObject({ status: "published", skipped: null });
    });

    it("and on a post that is already published", async () => {
      await seed("p1", [{ id: "f", account: "fb", status: "published", at: PUBLISHED_AT }, waiting()]);
      await skip(agent);
      expect((await markDestinationPostedRecord(ctx, person, { postId: "p1", destinationId: "d1" })).status).toBe("published");
      expect((await copy("d1")).status).toBe("published");
      expect(new Date(String((await row()).published_at)).toISOString()).toBe(PUBLISHED_AT);
    });
  });
});
