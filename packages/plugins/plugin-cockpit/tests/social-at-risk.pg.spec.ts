/**
 * Social's at-risk card against a real Postgres for the Cockpit's asks (the host SQL rules apply), with the fake
 * host for issues, comments, wakes and events (PAR-17962 T2). CI sets COCKPIT_REQUIRE_PG (pib-plugins-ci.yml), so
 * this file fails there instead of skipping without embedded Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HANDOFF_EVENTS, PIB_PLUGINS, pluginEvent, type SocialPostAtRisk, type SocialPostsAtRisk } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "../src/namespace.js";
import { saveTeam } from "../src/roles.js";
import { AT_RISK_OPTIONS, atRiskOriginId, onSocialPostsAtRisk, TEST_LINE, TEST_MARKER } from "../src/social-at-risk.js";
import { ORIGIN } from "../src/constants.js";
import { COMPANY, embeddedAvailable } from "./helpers/pg.js";
import { startWorlds, type Hybrid } from "./helpers/hybrid.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;

describe("CI runs this file", () => {
  it.runIf(Boolean(process.env.COCKPIT_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));
});

const A = COMPANY;
const OP = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OWNER = "user-owner";
const NOW = "2026-12-10T08:07:00.000Z";
const EVENT = pluginEvent(PIB_PLUGINS.social, HANDOFF_EVENTS.socialPostsAtRisk);

function post(id: string, firstLine = `Launch post ${id}`): SocialPostAtRisk {
  return { id, at: "2026-12-10T18:00:00.000Z", steps: ["schedule"], link: "/PAR/social?tab=calendar", firstLine };
}
const list = (posts: SocialPostAtRisk[], day = "2026-12-10", scopeKey = "own"): SocialPostsAtRisk => ({ companyId: A, scopeKey, scopeName: null, day, posts });

d("social.posts.at-risk card (Postgres)", () => {
  let worlds: Awaited<ReturnType<typeof startWorlds>>;
  beforeAll(async () => {
    worlds = await startWorlds();
  }, 120_000);
  afterAll(async () => {
    await worlds?.stop();
  });

  async function make(owner: string | null = OWNER) {
    const w = await worlds.make({ savedConfigs: { [A]: {} }, prefixes: { [A]: "PAR" }, agents: [{ id: OP, companyId: A, name: "PiB", status: "active", role: "general" }] }, NOW);
    await saveTeam(w.env, A, { operatorAgentId: OP, ownerUserId: owner }, null);
    return w;
  }
  const send = (w: Hybrid, payload: SocialPostsAtRisk, companyId = A) => w.fire(EVENT, { companyId, payload: payload as never });
  const rows = async (w: Hybrid) => (await w.client.query(`SELECT * FROM ${NAMESPACE}.asks WHERE company_id = $1 ORDER BY asked_at, id`, [A])).rows as Array<Record<string, any>>;
  const cards = (w: Hybrid, scopeKey = "own") => [...w.issues.values()].filter((i) => i.originId === atRiskOriginId(scopeKey, A));

  it("5 identical events → one decision card with no effect, on the fixed origin id, returning to the Operator", async () => {
    const w = await make();
    for (let i = 0; i < 5; i += 1) await send(w, list([post("p1"), post("p2")]));
    const issues = cards(w);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ originKind: ORIGIN.ask, originId: `cockpit:ask:social-at-risk:own:${A}`, status: "in_review", assigneeUserId: OWNER });
    const all = await rows(w);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ issue_id: issues[0]!.id, kind: "decision", effect: null, status: "open", source: "cockpit", return_agent_id: OP, agent_id: null, run_id: null, options: [...AT_RISK_OPTIONS] });
    expect((all[0]!.links as Array<{ label: string }>).map((l) => l.label)).toEqual(["Social calendar", "Post p1", "Post p2"]);
    // Another scope is its own card.
    await send(w, list([post("c1")], "2026-12-10", "company:northwind"));
    expect(cards(w, "company:northwind")).toHaveLength(1);
    expect(await rows(w)).toHaveLength(2);
  });

  it("5 events for one scope delivered at once → still one card (events of a scope run one at a time)", async () => {
    const w = await make();
    await Promise.all([1, 2, 3, 4, 5].map((n) => send(w, list(Array.from({ length: n }, (_, i) => post(`p${i + 1}`))))));
    expect(cards(w)).toHaveLength(1);
    expect(await rows(w)).toHaveLength(1);
    // The last list is the one on the card.
    expect((await rows(w))[0]!.question).toContain("These 5 planned posts are");
    // Two scopes at once still get one card each.
    await Promise.all([send(w, list([post("c1")], "2026-12-10", "company:a1")), send(w, list([post("c1")], "2026-12-10", "company:a1")), send(w, list([post("d1")], "2026-12-10", "contact:b2"))]);
    expect(cards(w, "company:a1")).toHaveLength(1);
    expect(cards(w, "contact:b2")).toHaveLength(1);
  });

  it("a changed list → the ask row and issue are rewritten, with one comment", async () => {
    const w = await make();
    await send(w, list([post("p1")]));
    await send(w, list([post("p1"), post("p2")]));
    const [row] = await rows(w);
    expect(row!.question).toContain("These 2 planned posts are");
    expect(row!.issue_title).toBe("2 planned posts not scheduled, 12 h or less to go");
    expect(w.comments.filter((c) => c.issueId === cards(w)[0]!.id).map((c) => c.body).filter((b) => b.includes("Added:"))).toHaveLength(1);
  });

  it("the owner's answer → handBack wakes the Operator; no effect is started or announced", async () => {
    const w = await make();
    await send(w, list([post("p1")]));
    const card = cards(w)[0]!;
    const commentId = w.userComment(card.id, "Get them scheduled today (PiB follows up)", OWNER);
    await w.fire("issue.comment.created", { companyId: A, entityType: "issue", entityId: card.id, actorType: "user", actorId: OWNER, payload: { commentId } });
    const [row] = await rows(w);
    expect(row).toMatchObject({ status: "answered", answered_by_user_id: OWNER, effect_key: null, effect_status: null, effect_announced_count: 0 });
    expect(row!.handed_back_at).not.toBeNull();
    expect(w.issues.get(card.id)).toMatchObject({ assigneeAgentId: OP, assigneeUserId: null, status: "todo" });
    expect(w.wakeups).toEqual([card.id]);
    expect(w.emitted.filter((e) => e.name.startsWith("ask."))).toEqual([]);
    // Same day: no second card. Next day: a new one.
    await send(w, list([post("p1"), post("p2")]));
    expect(cards(w)).toHaveLength(1);
    w.clock.set("2026-12-11T06:07:00.000Z");
    await send(w, list([post("p3")], "2026-12-11"));
    expect(cards(w)).toHaveLength(2);
    expect((await rows(w)).map((r) => r.status)).toEqual(["answered", "open"]);
  });

  it("an empty list resolves the card by its ask id; a new list opens a new card", async () => {
    const w = await make();
    await send(w, list([post("p1")]));
    const first = cards(w)[0]!;
    await send(w, list([]));
    expect((await rows(w))[0]).toMatchObject({ status: "resolved" });
    expect((await rows(w))[0]!.closed_at).not.toBeNull();
    expect(w.issues.get(first.id)!.status).toBe("done");
    await send(w, list([post("p2")]));
    expect(cards(w)).toHaveLength(2);
    // Same clock, so the order of the two rows is not fixed: compare as a set.
    expect((await rows(w)).map((r) => r.status).sort()).toEqual(["open", "resolved"]);
  });

  it("an issue left without its ask (a stop between the two writes) is adopted, not doubled", async () => {
    const w = await make();
    const orphan = await w.ctx.issues.create({ companyId: A, title: "x", description: "", status: "in_review", assigneeUserId: OWNER, originKind: ORIGIN.ask as `plugin:${string}`, originId: atRiskOriginId("own", A) } as never);
    await send(w, list([post("p1")]));
    expect(cards(w)).toHaveLength(1);
    expect((await rows(w))[0]).toMatchObject({ issue_id: orphan.id, status: "open" });
  });

  it("drops another company's payload; skips with no owner and opens once one is set; runs with no run or person", async () => {
    const w = await make(null);
    expect(await onSocialPostsAtRisk(w.env, { companyId: A, payload: { ...list([post("p1")]), companyId: "33333333-3333-3333-3333-333333333333" } as never })).toBe("dropped");
    expect(await onSocialPostsAtRisk(w.env, { companyId: A, payload: list([post("p1")]) as never })).toBe("skipped");
    expect(await rows(w)).toEqual([]);
    expect([...w.issues.values()]).toEqual([]);
    await saveTeam(w.env, A, { ownerUserId: OWNER }, null);
    expect(await onSocialPostsAtRisk(w.env, { companyId: A, payload: list([post("p1")]) as never })).toBe("opened");
    expect(w.invokes).toEqual([]);
  });

  it("the live check's test posts give a Test: card with the no-action line", async () => {
    const w = await make();
    await send(w, list([post("t1", `${TEST_MARKER} (archive me)`)]));
    const [row] = await rows(w);
    expect(row!.issue_title.startsWith("Test: ")).toBe(true);
    expect(row!.question.startsWith(TEST_LINE)).toBe(true);
  });
});
