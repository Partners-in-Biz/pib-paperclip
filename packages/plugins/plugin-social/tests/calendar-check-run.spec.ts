/**
 * PAR-17962 T5: the calendar digest twice a day (06:00 and 14:00 local), one new issue per scope and slot, older open
 * digests of the scope closed, the slot marker written after the work, and the readiness dry-run section.
 * Run hour by hour against an in-memory host (issues, state, comments, wakes); posts come from a fake `ctx.db.query`.
 */
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";

const cfg = vi.hoisted(() => ({ readinessEscalation: false, cadenceThrows: false, cadence: null as unknown, focus: null as null | Record<string, unknown>, focusThrows: false }));
vi.mock("../src/growth/sql.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/growth/sql.js")>()),
  sqlCoreStore: () => ({
    findProgram: async () => {
      if (cfg.focusThrows) throw new Error("focus read failed");
      return { constraints: { focus: cfg.focus } };
    },
  }),
}));
vi.mock("../src/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config.js")>()),
  loadSocialConfig: async () => ({ timezone: "Africa/Johannesburg", readinessEscalation: cfg.readinessEscalation }),
}));
vi.mock("../src/cadence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cadence.js")>()),
  getCadence: async () => {
    if (cfg.cadenceThrows) throw new Error("cadence read failed");
    return cfg.cadence as never;
  },
}));
vi.mock("../src/oauth/flow.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/oauth/flow.js")>()),
  socialPath: async () => "/PAR/social?tab=calendar",
}));
vi.mock("../src/issues.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/issues.js")>()),
  socialAssignee: async () => ({ assigneeAgentId: "agent-social", via: "social" }),
  projectIdForRow: async () => "project-social",
}));

const { normalizeCadence } = await import("../src/cadence.js");
const { digestOrigin, digestScopeOf, runCalendarCheck, slotOf } = await import("../src/calendar-check.js");
const { ORIGIN_KIND } = await import("../src/issues.js");
type ReadinessAction = import("../src/readiness-escalation.js").ReadinessAction;

const CO = "co-1";
const H = 3_600_000;
// 2026-12-10 00:07 in Johannesburg (UTC+2).
const T0 = Date.parse("2026-12-09T22:07:00Z");
const at = (h: number) => new Date(T0 + h * H);

interface FakeIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  status: string;
  originKind?: string;
  originId?: string | null;
  assigneeAgentId: string | null;
}

interface PostRow {
  id: string;
  status: string;
  scheduled_at: string;
  published_at: string | null;
  body: string;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  accounts: string | null;
}

function world() {
  cfg.readinessEscalation = false;
  cfg.cadenceThrows = false;
  cfg.cadence = null;
  cfg.focus = null;
  cfg.focusThrows = false;
  const issues: FakeIssue[] = [];
  const comments: Array<{ issueId: string; body: string }> = [];
  const wakes: string[] = [];
  const docs: Array<{ issueId: string; key: string; body: string }> = [];
  const state = new Map<string, unknown>();
  const posts: PostRow[] = [];
  const accounts: Array<Record<string, string | null>> = [];
  const w = { failMarkerWrites: 0 };
  const ctx = {
    db: {
      namespace: "plugin_social",
      query: async (sql: string) => structuredClone(sql.includes(".posts p") ? posts : accounts),
    },
    state: {
      get: async (k: { stateKey: string }) => structuredClone(state.get(k.stateKey) ?? null),
      set: async (k: { stateKey: string }, value: unknown) => {
        if (k.stateKey === "last-slot" && w.failMarkerWrites > 0) {
          w.failMarkerWrites -= 1;
          throw new Error("state write failed");
        }
        state.set(k.stateKey, structuredClone(value));
      },
    },
    issues: {
      list: async (q: { originKind?: string; originId?: string; status?: string; limit?: number; offset?: number }) =>
        issues
          .filter((i) => (!q.originKind || i.originKind === q.originKind) && (!q.originId || i.originId === q.originId) && (!q.status || i.status === q.status))
          .reverse()
          .slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 50)),
      get: async (id: string) => issues.find((i) => i.id === id) ?? null,
      create: async (input: Partial<FakeIssue> & { title: string }) => {
        const n = issues.length + 1;
        const issue: FakeIssue = { id: `iss-${n}`, identifier: `PAR-${n}`, description: "", status: "todo", assigneeAgentId: null, ...input } as FakeIssue;
        issues.push(issue);
        return issue;
      },
      update: async (id: string, patch: Partial<FakeIssue>) => Object.assign(issues.find((i) => i.id === id)!, patch),
      createComment: async (issueId: string, body: string) => void comments.push({ issueId, body }),
      documents: { upsert: async (input: { issueId: string; key: string; body: string }) => void docs.push(input) },
      requestWakeup: async (issueId: string) => {
        wakes.push(issueId);
        return { queued: true };
      },
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  } as unknown as PluginContext;
  const addPost = (id: string, status: string, hoursFromT0: number, body: string, scope: Partial<PostRow> = {}) =>
    posts.push({ id: `${id}-0000-post`, status, scheduled_at: at(hoursFromT0).toISOString(), published_at: null, body, client_kind: null, client_ref: null, client_name: null, accounts: "acc-fb", ...scope });
  const digests = () => issues.filter((i) => i.originId?.startsWith("calendar-check:"));
  const run = (hoursFromT0: number, actions: ReadinessAction[] | null = []) => runCalendarCheck(ctx, CO, at(hoursFromT0), { readiness: actions ? { actions } : null });
  return { w, ctx, issues, comments, docs, wakes, state, posts, accounts, addPost, digests, run };
}

const action = (postId: string, hoursLeft: number): ReadinessAction => ({
  postId,
  scopeKey: "own",
  at: at(hoursLeft + 6).toISOString(),
  hoursLeft,
  tiers: [72, 24, 12],
  steps: [{ step: "media", detail: "Instagram needs an image" }, { step: "review", detail: "Still a draft." }],
  firstLine: "Launch day for the new site.",
});

describe("slots", () => {
  it("06:00 and 14:00 local, nothing before 06:00", () => {
    expect([0, 5, 6, 13, 14, 23].map(slotOf)).toEqual([null, null, "06", "06", "14", "14"]);
  });

  it("reads the scope of slot ids and of the older daily ids, colons in the scope included", () => {
    expect(digestOrigin("own", "2026-12-10", "06")).toBe("calendar-check:own:2026-12-10:06");
    expect(digestScopeOf("calendar-check:own:2026-12-10:06")).toBe("own");
    expect(digestScopeOf("calendar-check:own:2026-12-05")).toBe("own");
    expect(digestScopeOf("calendar-check:company:abc:2026-12-10:14")).toBe("company:abc");
    expect(digestScopeOf("readiness-pib:own:2026-12-10")).toBeNull();
  });
});

describe("the digest twice a day", () => {
  it("runs at the first hourly run at or after 06:00 and 14:00 local, never twice in one slot", async () => {
    const t = world();
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    expect((await t.run(5)).ran).toBe(false); // 05:07
    expect(await t.run(6)).toMatchObject({ ran: true, slot: "06", opened: 1, closed: 0 }); // 06:07
    for (const h of [7, 8, 13]) expect((await t.run(h)).ran).toBe(false);
    expect(await t.run(14)).toMatchObject({ ran: true, slot: "14", opened: 1, closed: 1 }); // 14:07
    for (const h of [15, 20, 23]) expect((await t.run(h)).ran).toBe(false);
    expect(t.digests().map((i) => i.originId)).toEqual(["calendar-check:own:2026-12-10:06", "calendar-check:own:2026-12-10:14"]);
    expect(t.digests()[1]).toMatchObject({ originKind: ORIGIN_KIND, assigneeAgentId: "agent-social", status: "todo" });
    expect(t.digests()[1]!.title).toContain("Social calendar check 2026-12-10 14:00: 1 missed");
    expect(t.wakes).toEqual(["iss-1", "iss-2"]);
    // Next day 06:00 opens a new one and closes the 14:00 one.
    expect(await t.run(30)).toMatchObject({ ran: true, slot: "06", opened: 1, closed: 1 });
    expect(t.digests().map((i) => i.status)).toEqual(["done", "done", "todo"]);
  });

  it("14:00 closes the same day's 06:00 issue with a link to the new one, and never adds a report to an older issue", async () => {
    const t = world();
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    await t.run(6);
    const morning = t.digests()[0]!;
    await t.run(14);
    const afternoon = t.digests()[1]!;
    expect(morning.status).toBe("done");
    expect(afternoon.status).toBe("todo");
    const onMorning = t.comments.filter((c) => c.issueId === morning.id);
    expect(onMorning).toEqual([{ issueId: morning.id, body: "Replaced by [PAR-2](/PAR/issues/PAR-2), the 2026-12-10 14:00 calendar check. Closing this issue." }]);
    expect(t.comments.filter((c) => c.issueId === afternoon.id)).toEqual([]);
  });

  it("closes an older open daily digest of the scope (the PAR-16533 case), and one of a scope with nothing to report", async () => {
    const t = world();
    t.issues.push({ id: "old-own", identifier: "PAR-16533", title: "Social calendar check 2026-12-05", description: "", status: "blocked", originKind: ORIGIN_KIND, originId: "calendar-check:own:2026-12-05", assigneeAgentId: "agent-rhea" });
    t.issues.push({ id: "old-client", identifier: "PAR-900", title: "Acme: Social calendar check", description: "", status: "todo", originKind: ORIGIN_KIND, originId: "calendar-check:company:acme:2026-12-09", assigneeAgentId: "agent-rhea" });
    t.issues.push({ id: "other", identifier: "PAR-901", title: "Readiness", description: "", status: "todo", originKind: ORIGIN_KIND, originId: "readiness-pib:own:2026-12-10", assigneeAgentId: null });
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    expect(await t.run(6)).toMatchObject({ opened: 1, closed: 2 });
    expect(t.issues.find((i) => i.id === "old-own")!.status).toBe("done");
    expect(t.comments.filter((c) => c.issueId === "old-own").map((c) => c.body)).toEqual([expect.stringMatching(/^Replaced by \[PAR-4\]/)]);
    expect(t.issues.find((i) => i.id === "old-client")!.status).toBe("done");
    expect(t.comments.find((c) => c.issueId === "old-client")!.body).toBe("The 2026-12-10 06:00 calendar check found nothing new to report for this scope. Closing this issue.");
    expect(t.issues.find((i) => i.id === "other")!.status).toBe("todo");
  });

  describe("a cadence with an account scope (PAR-19664)", () => {
    const acct = (id: string, platform: string, name: string) => ({ id, platform, display_name: name, client_kind: null, client_ref: null, client_name: null });
    const five = [acct("a1", "facebook", "PIB"), acct("a2", "instagram", "partners_in_biz"), acct("a3", "linkedin", "Partners in Biz"), acct("x1", "instagram", "Other IG"), acct("x2", "linkedin", "Peet")];
    const scoped = () => normalizeCadence({ postsPerDay: 3, windowStart: "08:00", windowEnd: "18:00", lookaheadDays: 1, accountIds: ["a1", "a2", "a3"] }, "u1", at(6));

    it("the digest counts and lists only the in-scope accounts", async () => {
      const t = world();
      t.accounts.push(...five);
      cfg.cadence = scoped();
      expect(await t.run(6)).toMatchObject({ ran: true, opened: 1 });
      const text = t.digests()[0]!.description;
      expect(text).toContain("3 a day on 3 chosen accounts");
      expect(text).toContain("Facebook (PIB) 0/3");
      expect(text).toContain("Instagram (partners_in_biz) 0/3");
      expect(text).toContain("LinkedIn (Partners in Biz) 0/3");
      expect(text).not.toContain("Other IG");
      expect(text).not.toContain("Peet");
    });

    it("no digest when the in-scope accounts are full, even with the excluded ones empty", async () => {
      const t = world();
      t.accounts.push(...five);
      cfg.cadence = scoped();
      // 08:00, 13:00 and 18:00 local (06:00, 11:00 and 16:00Z) today and tomorrow for the three in-scope accounts.
      [0, 24].flatMap((d) => [7.8833, 12.8833, 17.8833].map((h) => h + d)).forEach((h, i) => t.addPost(`p${i}`, "scheduled", h, `Slot ${i}: a distinct line about ${["maths", "design", "email", "pricing", "tools", "habits"][i]} for owners.`, { accounts: "a1,a2,a3" }));
      expect(await t.run(6)).toMatchObject({ ran: true, opened: 0 });
      expect(t.digests()).toHaveLength(0);
    });
  });

  it("a scope whose run failed keeps its older digest open", async () => {
    const t = world();
    t.issues.push({ id: "old-own", identifier: "PAR-16533", title: "old", description: "", status: "todo", originKind: ORIGIN_KIND, originId: "calendar-check:own:2026-12-09:14", assigneeAgentId: null });
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    // The cadence is read for a scope with accounts; that read throws.
    t.accounts.push({ id: "acc-fb", platform: "facebook", display_name: "PIB", client_kind: null, client_ref: null, client_name: null });
    cfg.cadenceThrows = true;
    expect(await t.run(6)).toMatchObject({ ran: true, opened: 0, closed: 0 });
    expect(t.issues.find((i) => i.id === "old-own")!.status).toBe("todo");
  });

  it("writes the slot marker after the work: a crash after the create opens no second issue on the next run", async () => {
    const t = world();
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    t.w.failMarkerWrites = 1;
    expect((await t.run(6)).ran).toBe(false); // the marker write threw after the issue was created
    expect(t.digests()).toHaveLength(1);
    expect(t.state.get("last-slot")).toBeUndefined();
    expect(await t.run(7)).toMatchObject({ ran: true, slot: "06", opened: 0, closed: 0 });
    expect(t.digests()).toHaveLength(1);
    expect(t.wakes).toEqual(["iss-1"]);
    expect(t.state.get("last-slot")).toBe("2026-12-10:06");
    expect((await t.run(8)).ran).toBe(false);
  });

  it("a slot's issue a person already closed is not opened again", async () => {
    const t = world();
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    t.w.failMarkerWrites = 1;
    await t.run(6);
    t.digests()[0]!.status = "done";
    expect(await t.run(7)).toMatchObject({ ran: true, opened: 0 });
    expect(t.digests()).toHaveLength(1);
  });
});

describe("free slots alone (PAR-22664)", () => {
  const focus = (proof: string[], setAt = "a") => ({ month: "2026-12", theme: "Missed calls", audience: "Owners", offer: "Book a call", proof, metric: "calls", setBy: "u", setAt });
  const slots = () => {
    const t = world();
    t.accounts.push({ id: "acc-fb", platform: "facebook", display_name: "PIB", client_kind: null, client_ref: null, client_name: null });
    cfg.cadence = normalizeCadence({ postsPerDay: 2, windowStart: "08:00", windowEnd: "18:00", lookaheadDays: 2 }, "u1", at(6));
    cfg.focus = focus(["Proof one"]);
    return t;
  };
  /** The first check reports the slots (no focus was reported before); the person then closes it. */
  const seen = async () => {
    const t = slots();
    expect(await t.run(6)).toMatchObject({ opened: 1 });
    t.digests()[0]!.status = "done";
    return t;
  };

  it("an unchanged focus opens no issue, also when only its saved time differs", async () => {
    const t = await seen();
    cfg.focus = focus(["Proof one"], "b");
    expect(await t.run(14)).toMatchObject({ ran: true, opened: 0 });
    expect(await t.run(30)).toMatchObject({ ran: true, opened: 0 });
    expect(t.digests()).toHaveLength(1);
  });

  it("leaves the open issue with the free slots open", async () => {
    const t = slots();
    await t.run(6);
    expect(await t.run(14)).toMatchObject({ opened: 0, closed: 0 });
    expect(t.digests().map((i) => i.status)).toEqual(["todo"]);
  });

  it("a changed proof list opens one", async () => {
    const t = await seen();
    cfg.focus = focus(["Proof one", "Proof two"]);
    expect(await t.run(14)).toMatchObject({ opened: 1 });
    t.digests()[1]!.status = "done";
    expect(await t.run(30)).toMatchObject({ opened: 0 });
  });

  it("a missed post opens one", async () => {
    const t = await seen();
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    expect(await t.run(14)).toMatchObject({ opened: 1 });
    expect(t.digests()[1]!.title).toContain("1 missed");
  });

  it("a post not approved and due in the next 48 h opens one that lists it; later than 48 h does not", async () => {
    const t = await seen();
    t.addPost("f", "review", 85, "A later post that is still waiting for its review.");
    expect(await t.run(14)).toMatchObject({ opened: 0 });
    t.addPost("s", "approved", 40, "Your app should work with no signal at all.");
    expect(await t.run(30)).toMatchObject({ opened: 1 });
    expect(t.digests()[1]!.title).toContain("1 not approved, due within 48 h");
    expect(t.digests()[1]!.description).toContain("`s-0000-p`");
    expect(t.digests()[1]!.description).not.toContain("`f-0000-p`");
  });

  it("a scheduled post with no destination, due in the next 48 h, counts as not approved (PAR-22500)", async () => {
    const t = await seen();
    t.addPost("n", "scheduled", 40, "A booked time with nowhere to publish to yet.", { accounts: null });
    expect(await t.run(30)).toMatchObject({ opened: 1 });
    expect(t.digests()[1]!.title).toContain("1 not approved, due within 48 h");
    expect(t.digests()[1]!.description).toContain("`n-0000-p`");
  });

  it("a focus that cannot be read counts as changed, so the slots are not hidden", async () => {
    const t = await seen();
    cfg.focusThrows = true;
    expect(await t.run(14)).toMatchObject({ opened: 1 });
  });

  it("a same-opening group opens one", async () => {
    const t = await seen();
    t.addPost("g", "scheduled", 60, "Zetamac or Velox? Different jobs for different minds.");
    t.addPost("h", "scheduled", 70, "Zetamac or Velox? Different jobs for different minds.");
    expect(await t.run(14)).toMatchObject({ opened: 1 });
    expect(t.digests()[1]!.title).toContain("1 same-opening groups");
  });

  it("a crash before the slot marker does not lose or repeat the focus report", async () => {
    const t = slots();
    t.w.failMarkerWrites = 1;
    await t.run(6);
    expect(await t.run(7)).toMatchObject({ ran: true, opened: 0, closed: 0 });
    expect(t.digests().map((i) => i.status)).toEqual(["todo"]);
  });
});

describe("the digest text", () => {
  it("has no upcoming section: a draft due in 20 h alone opens nothing", async () => {
    const t = world();
    t.addPost("c", "review", 26, "Your app should work with no signal at all.");
    expect(await t.run(6, [])).toMatchObject({ ran: true, opened: 0 });
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    await t.run(14, []);
    const text = t.digests()[0]!.description;
    expect(text).not.toContain("Next 48 hours");
    expect(text).not.toContain("c-0000-p");
    expect(text).toContain("## Missed");
  });

  it("lists the readiness dry run while the switch is off, and opens a digest for it alone", async () => {
    const t = world();
    t.addPost("d", "draft", 17, "Launch day for the new site.");
    expect(await t.run(6, [action("d-0000-post", 11)])).toMatchObject({ opened: 1 });
    const issue = t.digests()[0]!;
    expect(issue.title).toContain("1 to escalate (dry run)");
    expect(issue.description).toContain("## Readiness (dry run)");
    expect(issue.description).toContain("`d-0000-p`");
    expect(issue.description).toContain("would open: creator issue, PiB line, Peet's card");
    expect(issue.description).toContain("missing: media, review");
  });

  it("keeps the description at 3,000 characters or less and puts the whole text in the full-description document (PAR-19459)", async () => {
    const t = world();
    for (let i = 0; i < 60; i += 1) t.addPost(`m${String(i).padStart(2, "0")}`, "draft", -30 - i, `Missed post number ${i}: ${"a long opening line about the launch ".repeat(3)}`);
    expect(await t.run(6, [])).toMatchObject({ opened: 1 });
    const issue = t.digests()[0]!;
    expect(issue.description.length).toBeLessThanOrEqual(3000);
    expect(issue.description).toContain("full-description");
    expect(t.docs).toHaveLength(1);
    expect(t.docs[0]).toMatchObject({ issueId: issue.id, key: "full-description" });
    expect(t.docs[0]!.body.length).toBeGreaterThan(3000);
    expect(t.docs[0]!.body).toContain("m59-0000");
  });

  it("the dry-run section says so when there is nothing to escalate, or the dry run did not run", async () => {
    const t = world();
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    await t.run(6, []);
    expect(t.digests()[0]!.description).toContain("## Readiness (dry run)");
    expect(t.digests()[0]!.description).toContain("- Nothing: no post in this scope");
    await t.run(14, null);
    expect(t.digests()[1]!.description).toContain("- The dry run did not run this time");
  });

  it("has no dry-run section while the switch is on, even when actions are passed", async () => {
    const t = world();
    cfg.readinessEscalation = true;
    t.addPost("a", "draft", -30, "Zetamac or Velox? Different jobs for different minds.");
    await t.run(6, [action("a-0000-post", 11)]);
    const issue = t.digests()[0]!;
    expect(issue.description).not.toContain("Readiness (dry run)");
    expect(issue.title).not.toContain("dry run");
  });
});
