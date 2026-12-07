/** PAR-16197 T6: yelp as a profile host, the review-profile finding (template version 5 only) and the ChatGPT Business closing rule. */
import { describe, expect, it } from "vitest";
import { entityFindings, profileKind, type EntityResult } from "../src/checks/geo.js";
import { evidenceBlocker } from "../src/engine/guards.js";
import { GEO_TASK_KEYS, GEO_TASKS } from "../src/templates/geo.js";
import { PLAYBOOKS } from "../src/templates/playbooks.js";

const entity = (sameAs: string[]): EntityResult => ({ found: true, types: ["Organization"], id: "https://acme.co.za/#org", name: "Acme", sameAs, phone: "+27 21 555 0100", score: 100, checks: [] });
const REVIEW = /No review-platform profile in sameAs/;

describe("review profiles", () => {
  it("recognises yelp and keeps the other hosts", () => {
    expect(profileKind("https://yelp.fakesite.com/biz/acme")).toBe("other");
    expect(profileKind("https://www.yelp.com/biz/acme-cape-town")).toBe("yelp");
    expect(profileKind("https://www.yelp.co.uk/biz/acme")).toBe("yelp");
    expect(profileKind("https://www.trustpilot.com/review/acme.co.za")).toBe("trustpilot");
    expect(profileKind("https://hellopeter.com/acme")).toBe("hellopeter");
    expect(profileKind("https://example.com/yelp")).toBe("other");
  });

  it("raises the missing review-profile finding on template version 5 only", () => {
    const social = entity(["https://www.linkedin.com/company/acme", "https://www.facebook.com/acme", "https://www.instagram.com/acme"]);
    expect(entityFindings(social, "https://acme.co.za/", 5).some((f) => REVIEW.test(f.finding))).toBe(true);
    expect(entityFindings(social, "https://acme.co.za/", 6).some((f) => REVIEW.test(f.finding))).toBe(true);
    expect(entityFindings(social, "https://acme.co.za/", 4).some((f) => REVIEW.test(f.finding))).toBe(false);
    expect(entityFindings(social, "https://acme.co.za/").some((f) => REVIEW.test(f.finding))).toBe(false);
    for (const host of ["https://www.yelp.com/biz/acme", "https://www.trustpilot.com/review/acme.co.za", "https://hellopeter.com/acme"]) {
      expect(entityFindings(entity([host]), "https://acme.co.za/", 5).some((f) => REVIEW.test(f.finding))).toBe(false);
    }
    const finding = entityFindings(social, "https://acme.co.za/", 5).find((f) => REVIEW.test(f.finding));
    expect(finding).toMatchObject({ category: "geo", severity: "low" });
  });
});

describe("the two new GEO tasks", () => {
  it("are in the add-on with a playbook each, and the add-on has 13 tasks", () => {
    expect(GEO_TASKS).toHaveLength(13);
    for (const key of ["w1-geo-chatgpt-business", "w2-geo-review-profiles"]) {
      expect(GEO_TASK_KEYS).toContain(key);
      expect(PLAYBOOKS[key], key).toBeDefined();
    }
  });

  it("the ChatGPT Business task closes only on 'claimed' or 'not available for this listing or country'", () => {
    const key = "w1-geo-chatgpt-business";
    expect(evidenceBlocker(key, "The listing is claimed by the owner: https://example.com/x")).toBeNull();
    expect(evidenceBlocker(key, "ChatGPT Business is not available for this listing or country (checked the help page).")).toBeNull();
    expect(evidenceBlocker(key, "Looked into it, nothing to report")).toMatch(/claimed/);
    expect(evidenceBlocker("w1-geo-entity", "anything")).toBeNull();
  });
});

// --- call sites (reviewer: PR #1584) ---------------------------------------------------------------------------------
import * as db from "../src/db.js";
import { createSprint } from "../src/service/sprints.js";
import { completeTask } from "../src/service/tasks.js";
import { memTables } from "./helpers/mem-db.js";
import { world as rehearsalWorld } from "./helpers/rehearsal-world.js";
import { seoHost, sprintRoutes, taskRow } from "./helpers/seo-host.js";

const agent = { kind: "agent" as const, agentId: "agent-1", runId: "run-1", responsibleUserId: null };
const person = { kind: "user" as const, userId: "user-1" };

describe("completing the ChatGPT Business task", () => {
  const chatgpt = () => taskRow({ id: "t-1", template_key: "w1-geo-chatgpt-business", task_type: "geo-chatgpt-business", week: 1, phase: 1, due_day: 1, title: "Claim ChatGPT Business", playbook_key: "w1-geo-chatgpt-business", status: "in_progress" });
  const host = () => {
    const mem = memTables({ sprint_tasks: [chatgpt()] });
    const h = seoHost({ routes: [...mem.routes, ...sprintRoutes] });
    mem.attach(h);
    return { ...h, mem };
  };

  it("refuses an agent whose summary says neither outcome, and leaves the task open", async () => {
    const h = host();
    await expect(completeTask(h.env, "co-1", agent, { taskId: "t-1", summary: "Looked into it, nothing to report" })).rejects.toThrow(/"claimed", or "not available for this listing or country"/);
    expect(h.mem.tasks[0]!.status).toBe("in_progress");
  });

  it("closes on 'claimed' and on 'not available for this listing or country'", async () => {
    for (const summary of ["The listing is claimed by the owner", "ChatGPT Business is not available for this listing or country"]) {
      const h = host();
      await expect(completeTask(h.env, "co-1", agent, { taskId: "t-1", summary })).resolves.toMatchObject({ status: "done" });
    }
  });

  it("does not bind a person closing it by hand", async () => {
    const h = host();
    await expect(completeTask(h.env, "co-1", person, { taskId: "t-1", summary: "done by hand" })).resolves.toMatchObject({ status: "done" });
  });
});

describe("create-sprint when the GEO default cannot be read", () => {
  const user = { kind: "user" as const, userId: "user-1" };
  const unreadable = () =>
    rehearsalWorld({
      routes: [[/FROM \S*switch_log WHERE company_id = \$1 AND scope = 'company' AND sprint_id IS NULL AND feature = 'geo'/, () => { throw new Error("switch_log unavailable"); }]],
    });

  it("starts with GEO off, seeds no GEO tasks and returns the warning", async () => {
    const w = unreadable();
    const result = (await createSprint(w.env, "co-1", user, { siteUrl: "https://acme.co.za", businessType: "local" })) as { switches: Record<string, boolean>; warnings: string[]; seededTasks: number };
    expect(result.switches.geo).toBe(false);
    expect(result.warnings).toContain(db.GEO_DEFAULT_UNREADABLE);
    expect(result.seededTasks).toBe(46);
  });

  it("a person's explicit GEO choice at creation still starts on, with no warning", async () => {
    const w = unreadable();
    const result = (await createSprint(w.env, "co-1", user, { siteUrl: "https://acme.co.za", businessType: "local", switches: { geo: true } })) as { switches: Record<string, boolean>; warnings: string[] };
    expect(result.switches.geo).toBe(true);
    expect(result.warnings).not.toContain(db.GEO_DEFAULT_UNREADABLE);
  });
});
