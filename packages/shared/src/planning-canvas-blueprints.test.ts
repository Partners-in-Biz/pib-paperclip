import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PLANNING_CANVAS_BLUEPRINT_IDS,
  PLANNING_CANVAS_BLUEPRINT_ISSUES_PER_CALL_MAX,
  PLANNING_CANVAS_BLUEPRINTS,
  planningCanvasBlueprint,
  planningCanvasFromBlueprintSchema,
} from "./planning-canvas-blueprints.js";
import { PLANNING_CANVAS_PLAYBOOK_IDS } from "./planning-canvas-playbooks.js";
import { PLANNING_CANVAS_WIREFRAME_IDS } from "./planning-canvas-wireframes.js";
import { PLANNING_CANVAS_WORKSHOP_IDS } from "./planning-canvas-workshops.js";
import { importMarkdownOutline } from "./planning-canvas-import.js";
import { planningCanvasFlowDataSchema, planningCanvasItemInputSchema, planningCanvasNodeFieldsSchema } from "./validators/planning-canvas.js";

const AGENT = "11111111-1111-4111-8111-111111111111";

describe("planning canvas blueprints (PAR-13941, C14)", () => {
  it("has the eleven blueprints, the nine playbooks, the four workshops and the three wireframes, one per id", () => {
    expect(PLANNING_CANVAS_BLUEPRINTS.map((blueprint) => blueprint.id)).toEqual([...PLANNING_CANVAS_BLUEPRINT_IDS]);
    expect(PLANNING_CANVAS_BLUEPRINT_IDS).toEqual(["sprint_plan", "okr_workshop", "roadmap", "retro", "launch_checklist", "agent_workflow_map", "ninety_day_sprint", "ai_initiative_plan", "technical_solution_design", "ux_research", "org_plan", ...PLANNING_CANVAS_PLAYBOOK_IDS, ...PLANNING_CANVAS_WORKSHOP_IDS, ...PLANNING_CANVAS_WIREFRAME_IDS]);
    expect(PLANNING_CANVAS_BLUEPRINTS.filter((blueprint) => blueprint.category === "blueprint")).toHaveLength(11);
    expect(PLANNING_CANVAS_BLUEPRINTS.filter((blueprint) => blueprint.category === "playbook").map((blueprint) => blueprint.id)).toEqual([...PLANNING_CANVAS_PLAYBOOK_IDS]);
    expect(PLANNING_CANVAS_BLUEPRINTS.filter((blueprint) => blueprint.category === "wireframe").map((blueprint) => blueprint.id)).toEqual(["wireframe_web_page", "wireframe_mobile_app", "wireframe_component_sheet"]);
    expect(PLANNING_CANVAS_BLUEPRINTS.filter((blueprint) => blueprint.category === "workshop").map((blueprint) => blueprint.id)).toEqual([...PLANNING_CANVAS_WORKSHOP_IDS]);
  });

  describe.each(PLANNING_CANVAS_WORKSHOP_IDS.map((id) => [id, planningCanvasBlueprint(id)!] as const))("workshop %s", (_id, blueprint) => {
    const nodes = blueprint.items.filter((item) => item.itemType === "node");
    const kinds = (kind: string) => nodes.filter((item) => item.itemType === "node" && item.kind === kind);

    it("has a poll node, and its data passes the poll schema with no sessionId", () => {
      expect(kinds("poll").length).toBeGreaterThan(0);
      for (const item of [...kinds("poll"), ...kinds("timer")]) {
        const data = (item as { data?: Record<string, unknown> }).data!;
        expect(data.sessionId, item.key).toBeUndefined();
      }
      expect(JSON.stringify(blueprint.items)).not.toContain("sessionId");
    });

    it("vote polls name frames on this board", () => {
      const keys = new Set(nodes.map((item) => item.key));
      for (const item of kinds("poll")) {
        const data = (item as { data?: { optionKeys?: string[] } }).data!;
        for (const key of data.optionKeys ?? []) expect(keys.has(key), key).toBe(true);
      }
    });
  });

  it("retro and prioritise carry a timer", () => {
    for (const id of ["workshop_retro_dot_voting", "workshop_prioritise"] as const) {
      expect(planningCanvasBlueprint(id)!.items.some((item) => item.itemType === "node" && item.kind === "timer"), id).toBe(true);
    }
  });

  describe.each(PLANNING_CANVAS_BLUEPRINTS.map((blueprint) => [blueprint.id, blueprint] as const))("%s", (_id, blueprint) => {
    it("every item passes the add-op item schema, keys are unique and connectors join its own nodes", () => {
      const keys = blueprint.items.map((item) => item.key);
      expect(new Set(keys).size).toBe(keys.length);
      const nodes = new Set(blueprint.items.filter((item) => item.itemType === "node").map((item) => item.key));
      for (const item of blueprint.items) {
        const parsed = planningCanvasItemInputSchema.safeParse(item);
        expect(parsed.success, `${item.key}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
        if (item.itemType === "connector") {
          expect(nodes.has(item.fromKey) && nodes.has(item.toKey), item.key).toBe(true);
        }
      }
    });

    it("marks 1 to 49 plain nodes, and each one is still valid as an issue card", () => {
      expect(blueprint.issueKeys.length).toBeGreaterThan(0);
      expect(blueprint.issueKeys.length).toBeLessThan(PLANNING_CANVAS_BLUEPRINT_ISSUES_PER_CALL_MAX);
      for (const key of blueprint.issueKeys) {
        const item = blueprint.items.find((candidate) => candidate.key === key);
        expect(item?.itemType, key).toBe("node");
        if (item?.itemType !== "node") continue;
        expect(["sticky", "text", "shape"]).toContain(item.kind);
        expect(item.title.trim(), key).not.toBe("");
        const { itemType: _t, key: _k, ...fields } = item;
        const card = planningCanvasNodeFieldsSchema.safeParse({ ...fields, kind: "issue", ref: { id: AGENT } });
        expect(card.success, `${key}: ${JSON.stringify(card.error?.issues)}`).toBe(true);
      }
    });
  });

  describe("wireframes (PAR-21345)", () => {
    const nodesOf = (id: string) => planningCanvasBlueprint(id)!.items.filter((item) => item.itemType === "node");
    it("uses only wf_ shapes, and the sheet shows ten components", () => {
      for (const id of PLANNING_CANVAS_WIREFRAME_IDS) {
        for (const item of nodesOf(id)) if (item.kind === "shape") expect(item.shape, item.key).toMatch(/^wf_/);
      }
      const used = new Set(nodesOf("wireframe_component_sheet").map((item) => (item.kind === "shape" ? item.shape : "x")).filter((s) => s !== "x"));
      expect(used.size).toBe(10);
    });
    it("no two stencils overlap in any wireframe template (PAR-21924)", () => {
      const containers = new Set(["frame", "wf_phone", "wf_browser"]);
      for (const id of PLANNING_CANVAS_WIREFRAME_IDS) {
        const boxes = nodesOf(id).filter((item) => !(item.kind === "frame" || (item.kind === "shape" && containers.has(item.shape ?? ""))));
        for (let a = 0; a < boxes.length; a++) {
          for (let b = a + 1; b < boxes.length; b++) {
            const p = boxes[a]!;
            const q = boxes[b]!;
            const apart = p.x + p.width! <= q.x || q.x + q.width! <= p.x || p.y + p.height! <= q.y || q.y + q.height! <= p.y;
            expect(apart, `${id}: ${p.key} overlaps ${q.key}`).toBe(true);
          }
        }
      }
    });
    it("the mobile app has three screens and its buttons link screen to screen", () => {
      const nodes = nodesOf("wireframe_mobile_app");
      expect(nodes.filter((item) => item.kind === "frame").map((item) => item.key)).toEqual(["app-s1", "app-s2", "app-s3"]);
      const links = nodes.flatMap((item) => ((item as { links?: Array<{ frameKey: string }> }).links ?? []).map((l) => [item.key, l.frameKey]));
      expect(links).toEqual([["app-s1-button", "app-s2"], ["app-s2-button", "app-s3"]]);
    });
  });

  describe("ninety_day_sprint", () => {
    const blueprint = planningCanvasBlueprint("ninety_day_sprint")!;
    const nodes = blueprint.items.filter((item) => item.itemType === "node");

    it("marks the three reviews, amber, and nothing else", () => {
      expect(blueprint.issueKeys).toEqual(["review-30", "review-60", "review-90"]);
      for (const node of nodes) {
        if (node.itemType === "node" && node.kind === "sticky" && node.key.startsWith("review-")) expect(node.color).toBe("amber");
      }
      expect(nodes.filter((node) => node.itemType === "node" && node.color === "amber")).toHaveLength(3);
    });

    it("has 13 week stickies titled with the default plan line", () => {
      const weeks = nodes.filter((node) => node.key.startsWith("week-"));
      expect(weeks).toHaveLength(13);
      expect(weeks[0]!.itemType === "node" && weeks[0]!.title).toBe("Week 1: Tracking, access, CRM, follow-up speed.");
      expect(weeks[12]!.itemType === "node" && weeks[12]!.title).toBe("Week 13: Day-90 review.");
      weeks.forEach((week, i) => expect(week.itemType === "node" && week.title.startsWith(`Week ${i + 1}: `)).toBe(true));
    });

    it("overlaps nothing outside its own frame", () => {
      type N = Extract<(typeof blueprint.items)[number], { itemType: "node" }>;
      const all = nodes as N[];
      const hit = (a: N, b: N) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      const inside = (s: N, f: N) => s.x >= f.x && s.y >= f.y && s.x + s.width <= f.x + f.width && s.y + s.height <= f.y + f.height;
      for (let i = 0; i < all.length; i++) {
        for (let j = i + 1; j < all.length; j++) {
          const a = all[i]!;
          const b = all[j]!;
          if (!hit(a, b)) continue;
          const ok = (a.kind === "frame" && b.kind !== "frame" && inside(b, a)) || (b.kind === "frame" && a.kind !== "frame" && inside(a, b));
          expect(ok, `${a.key} overlaps ${b.key}`).toBe(true);
        }
      }
    });

    it("matches the skill markdown twin: same frame and sticky titles, in order", () => {
      const source = readFileSync(new URL("../../../skills/paperclip-canvas/references/ninety-day-sprint.md", import.meta.url), "utf8");
      const titles = (items: typeof blueprint.items) =>
        items.flatMap((item) => (item.itemType === "node" ? [`${item.kind}:${item.title}`] : []));
      expect(titles(importMarkdownOutline(source))).toEqual(titles(blueprint.items));
    });
  });

  it.each(["ai_initiative_plan", "technical_solution_design", "ux_research", "org_plan"] as const)("%s has frames, stickies, a table and stays inside the caps", (id) => {
    const blueprint = planningCanvasBlueprint(id)!;
    const kinds = new Set(blueprint.items.flatMap((item) => (item.itemType === "node" ? [item.kind] : [])));
    for (const kind of ["frame", "sticky", "table"]) expect(kinds.has(kind as never), kind).toBe(true);
    expect(blueprint.items.length).toBeLessThanOrEqual(200);
    expect(blueprint.issueKeys.length + 1).toBeLessThanOrEqual(PLANNING_CANVAS_BLUEPRINT_ISSUES_PER_CALL_MAX);
  });

  describe("AI playbooks (PAR-20557)", () => {
    const playbooks = PLANNING_CANVAS_BLUEPRINTS.filter((blueprint) => blueprint.category === "playbook");

    it("has nine, titled and described", () => {
      expect(playbooks).toHaveLength(9);
      for (const playbook of playbooks) {
        expect(playbook.title).toMatch(/ playbook$/);
        expect(playbook.description.length).toBeGreaterThan(20);
      }
    });

    describe.each(playbooks.map((playbook) => [playbook.id, playbook] as const))("%s", (_id, playbook) => {
      const flows = playbook.items.flatMap((item) => (item.itemType === "node" && item.kind === "flow" ? [item] : []));
      const stepsOf = () => flows.flatMap((flow) => ((flow as { data?: { steps?: string[] } }).data?.steps ?? []));

      it("has framed areas, prompt stickies and exactly one flow of 3 to 8 steps with no agentId", () => {
        const kinds = playbook.items.flatMap((item) => (item.itemType === "node" ? [item.kind] : []));
        expect(kinds.filter((kind) => kind === "frame").length).toBeGreaterThanOrEqual(5);
        expect(kinds.filter((kind) => kind === "sticky").length).toBeGreaterThanOrEqual(15);
        expect(flows).toHaveLength(1);
        const data = (flows[0] as { data?: unknown }).data;
        expect(planningCanvasFlowDataSchema.safeParse(data).success).toBe(true);
        expect(stepsOf().length).toBeGreaterThanOrEqual(3);
        expect(stepsOf().length).toBeLessThanOrEqual(8);
        expect(data).not.toHaveProperty("agentId");
        expect(playbook.items.length).toBeLessThanOrEqual(200);
      });

      it("keeps every step to board areas and board writes: no agent id, URL, send, email, publish or pay", () => {
        for (const step of stepsOf()) {
          expect(step, step).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
          expect(step, step).not.toMatch(/https?:|www\.|\.(com|org|io|net|app)\b|@/i);
          expect(step, step).not.toMatch(/send|e-?mail|publish|pay|purchase|\bbuy\b|invoice/i);
          expect(step, step).not.toMatch(/\b(slack|jira|figma|notion|google|github|salesforce|hubspot)\b/i);
        }
      });

      it("names a real area of its own board in every step but the last", () => {
        const frames = playbook.items.flatMap((item) => (item.itemType === "node" && item.kind === "frame" ? [item.title] : []));
        for (const step of stepsOf()) expect(frames.some((frame) => step.includes(`"${frame}"`)), step).toBe(true);
      });
    });
  });

  it("finds a blueprint by id, and nothing for an unknown id", () => {
    expect(planningCanvasBlueprint("retro")?.title).toBe("Retro");
    expect(planningCanvasBlueprint("nope")).toBeNull();
  });

  describe("apply body", () => {
    it("takes a blueprint, a key, and marked nodes with assignees", () => {
      const parsed = planningCanvasFromBlueprintSchema.safeParse({
        blueprintId: "retro",
        idempotencyKey: "k",
        title: "Sprint 12 retro",
        parentIssue: true,
        issues: [{ key: "action-1", assigneeAgentId: AGENT }, { key: "action-2" }],
      });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    });

    it.each([
      ["no idempotency key", { blueprintId: "retro" }],
      ["unknown blueprint", { blueprintId: "nope", idempotencyKey: "k" }],
      ["an unmarked node", { blueprintId: "retro", idempotencyKey: "k", issues: [{ key: "well-1" }] }],
      ["a key twice", { blueprintId: "retro", idempotencyKey: "k", issues: [{ key: "action-1" }, { key: "action-1" }] }],
      ["an unknown field", { blueprintId: "retro", idempotencyKey: "k", scope: "company" }],
      ["more than 50 issues", { blueprintId: "retro", idempotencyKey: "k", issues: Array.from({ length: 51 }, () => ({ key: "action-1" })) }],
    ])("refuses %s", (_label, body) => {
      expect(planningCanvasFromBlueprintSchema.safeParse(body).success).toBe(false);
    });
  });
});
