/**
 * Manifest capabilities test: verifies that every ctx method used by
 * ladder.ts, watch.ts, digest.ts and the pib-plugin-kit escalate function is covered
 * by the manifest's declared capabilities.
 */

import { describe, it, expect } from "vitest";
import manifest from "../src/manifest.js";
import type { PluginCapability } from "@paperclipai/plugin-sdk";

/**
 * Maps ctx methods to their required capabilities.
 * This is derived from server/src/services/plugin-capability-validator.ts
 * and must be kept in sync with it.
 */
const USED_METHODS_TO_CAPABILITIES: Record<string, PluginCapability[]> = {
  // ladder.ts / escalate / watch.ts - state operations
  "ctx.state.get": ["plugin.state.read"],
  "ctx.state.set": ["plugin.state.write"],

  // ladder.ts / escalate - issue read operations
  "ctx.issues.get": ["issues.read"],
  "ctx.issues.listComments": ["issue.comments.read"],
  "ctx.issues.relations.get": ["issue.relations.read"],
  // digest.ts - the host's approval cards that wait on the owner
  "ctx.issues.listInteractions": ["issue.interactions.read"],

  // ladder.ts / escalate - issue write operations
  "ctx.issues.create": ["issues.create"],
  "ctx.issues.update": ["issues.update"],
  "ctx.issues.createComment": ["issue.comments.create"],
  "ctx.issues.requestWakeup": ["issues.wakeup"],

  // decide-actions.ts (PAR-15315 T2) - acting as the owner from Cockpit → Decide
  "ctx.approvals.get": ["approvals.read"],
  "ctx.approvals.decide": ["approvals.respond"],
  "ctx.issues.respondInteraction": ["issue.interactions.respond"],
  "ctx.issues.createComment({ actorUserId })": ["issue.comments.create", "issue.comments.create_human_attributed"],

  // escalate - agent operations
  "ctx.agents.get": ["agents.read"],

  // watch.ts - database operations
  "ctx.db.query": ["database.namespace.read"],
};

describe("Cockpit manifest capabilities", () => {
  it("should declare all capabilities required by ladder.ts, watch.ts and escalate", () => {
    const manifestCapabilities = new Set(manifest.capabilities);

    const missing: string[] = [];

    for (const [method, requiredCaps] of Object.entries(USED_METHODS_TO_CAPABILITIES)) {
      for (const cap of requiredCaps) {
        if (!manifestCapabilities.has(cap)) {
          missing.push(`${method} requires ${cap}`);
        }
      }
    }

    expect(missing, `Missing capabilities:\n${missing.join("\n")}`).toEqual([]);
  });
});

/** Mirrors UI_SLOT_CAPABILITIES in server/src/services/plugin-capability-validator.ts (the host refuses an upgrade whose slot lacks its capability). */
const SLOT_CAPABILITY: Record<string, string> = {
  sidebar: "ui.sidebar.register",
  sidebarPanel: "ui.sidebar.register",
  page: "ui.page.register",
  detailTab: "ui.detailTab.register",
  // server/src/services/plugin-capability-validator.ts:180
  taskSidePanelTab: "ui.detailTab.register",
  dashboardWidget: "ui.dashboardWidget.register",
  globalToolbarButton: "ui.action.register",
  toolbarButton: "ui.action.register",
  contextMenuItem: "ui.action.register",
  commentContextMenuItem: "ui.action.register",
  settingsPage: "instance.settings.register",
};

describe("Cockpit manifest UI slots", () => {
  it("declares the capability of every slot type (PAR-14783: toolbarButton needs ui.action.register)", () => {
    const caps = new Set<string>(manifest.capabilities);
    const slots = (manifest.ui?.slots ?? []) as Array<{ id: string; type: string }>;
    const problems = slots.flatMap((s) => {
      const need = SLOT_CAPABILITY[s.type];
      return need ? (caps.has(need) ? [] : [`${s.id} (${s.type}) needs ${need}`]) : [`${s.id}: unknown slot type ${s.type}, add it to SLOT_CAPABILITY`];
    });
    expect(problems).toEqual([]);
  });
});
