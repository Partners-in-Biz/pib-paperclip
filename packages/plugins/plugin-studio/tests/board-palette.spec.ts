/**
 * PAR-21341: the board's client palette. The worker reads only the board core resolved (`actorContext.canvasBoard`),
 * never params; colours pass the shared theme hex rule; the panel's mapping, Apply theme and visibility.
 * The core side (board resolution, actor refusals, one 404) is tested through the real action route in
 * server/src/__tests__/planning-canvas-plugin-board-actions.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { brandKitOf, type BrandKitResult } from "@partnersinbiz/pib-plugin-kit";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { boardBrandPalette, resolvedBoard } from "../src/board-palette.js";
import { paletteReplyFrom, paletteTheme, showPalettePanel } from "../src/ui/board-palette.js";

const ctx = { events: { on: vi.fn(), emit: vi.fn() } } as any;
const COMPANY = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const BOARD = "33333333-3333-4333-8333-333333333333";
const projectBoard = { id: BOARD, scope: "project" as const, projectId: PROJECT, access: "edit" as const };
const acme = { kind: "company" as const, id: "acme", name: "Acme" } as any;
const read = (kit: Record<string, unknown>) => vi.fn(async (): Promise<BrandKitResult> => ({ status: "read", requestId: "r", client: { kind: "company", ref: "acme" }, kit: brandKitOf(kit), empty: false }));

describe("boardBrandPalette", () => {
  it("a project board reads its own project's client and returns the three colours only", async () => {
    const projectClient = vi.fn(async () => acme);
    const reader = read({ primaryColor: "#112233", secondaryColor: "#AABBCC", accentColor: "#ff0000", fonts: ["Inter"] });
    const out = await boardBrandPalette(ctx, COMPANY, projectBoard, { projectClient, reader });
    expect(projectClient).toHaveBeenCalledWith(ctx, COMPANY, PROJECT);
    expect(reader).toHaveBeenCalledWith(ctx, expect.objectContaining({ client: { kind: "company", ref: "acme" } }));
    expect(out).toEqual({ status: "ok", clientName: "Acme", colors: { primaryColor: "#112233", secondaryColor: "#aabbcc", accentColor: "#ff0000" } });
    expect(JSON.stringify(out)).not.toContain("Inter");
  });

  it("drops a colour that is not #rrggbb, so it never reaches the theme", async () => {
    const reader = read({ primaryColor: "red;}x{", secondaryColor: "url(https://evil.test/x)", accentColor: "#123456" });
    const out = await boardBrandPalette(ctx, COMPANY, projectBoard, { projectClient: async () => acme, reader });
    expect(out.colors).toEqual({ primaryColor: null, secondaryColor: null, accentColor: "#123456" });
    expect(paletteTheme(paletteReplyFrom(out))).toEqual({ colors: { amber: "#123456" } });
  });

  it("company and personal boards have no client and ask nothing", async () => {
    for (const scope of ["company", "personal"] as const) {
      const projectClient = vi.fn(async () => acme);
      const reader = read({ primaryColor: "#112233" });
      const out = await boardBrandPalette(ctx, COMPANY, { id: BOARD, scope, projectId: null, access: "edit" }, { projectClient, reader });
      expect(out).toEqual({ status: "no_client", clientName: null, colors: { primaryColor: null, secondaryColor: null, accentColor: null } });
      expect(projectClient).not.toHaveBeenCalled();
      expect(reader).not.toHaveBeenCalled();
      expect(paletteTheme(paletteReplyFrom(out))).toBeNull();
    }
  });

  it("a project with no client is no client; an empty kit or no CRM profile is empty", async () => {
    expect((await boardBrandPalette(ctx, COMPANY, projectBoard, { projectClient: async () => null })).status).toBe("no_client");
    const empty = await boardBrandPalette(ctx, COMPANY, projectBoard, { projectClient: async () => acme, reader: read({}) });
    expect(empty).toMatchObject({ status: "empty", clientName: "Acme" });
    expect(paletteTheme(paletteReplyFrom(empty))).toBeNull();
    const noProfile = await boardBrandPalette(ctx, COMPANY, projectBoard, { projectClient: async () => acme, reader: async () => ({ status: "failed", requestId: "r", reason: "no_profile" }) });
    expect(noProfile.status).toBe("empty");
  });

  it("refuses without a board from core (an older host)", () => {
    expect(() => resolvedBoard({ actor: { type: "user" } as any })).toThrow(expect.objectContaining({ code: "board_unresolved" }));
    expect(resolvedBoard({ actor: { type: "user", canvasBoard: projectBoard } as any })).toBe(projectBoard);
  });
});

describe("board-brand-palette action (worker)", () => {
  async function studio() {
    const harness = createTestHarness({ manifest });
    const at = new Date().toISOString();
    harness.seed({ accessMembers: [{ id: "m-u", companyId: COMPANY, principalType: "user", principalId: "user-1", status: "active", membershipRole: "member", grants: [], createdAt: at, updatedAt: at }] as any });
    await plugin.definition.setup(harness.ctx);
    return harness;
  }
  const person = (extra: Record<string, unknown>) => ({ companyId: COMPANY, actor: { type: "user", userId: "user-1", agentId: null, runId: null, companyId: COMPANY, onBehalfOfUserId: "user-1", onBehalfOfRestricted: false, ...extra } }) as any;

  it("a company board from core is no client, whatever client or project the params name", async () => {
    const harness = await studio();
    const out = await harness.performAction("board-brand-palette",
      { client: "company:acme", boardScope: { projectId: PROJECT, boardId: BOARD } },
      person({ canvasBoard: { id: BOARD, scope: "company", projectId: null, access: "edit" } }));
    expect(out).toMatchObject({ status: "no_client", clientName: null });
  });

  it("refuses without core's board, an agent, and a restricted member", async () => {
    const harness = await studio();
    const refused = (out: unknown) => expect(out).toMatchObject({ ok: false, refused: true });
    refused(await harness.performAction("board-brand-palette", { boardScope: { projectId: PROJECT, boardId: BOARD } }, person({})));
    expect(await harness.performAction("board-brand-palette", {}, person({}))).toMatchObject({ code: "board_unresolved" });
    refused(await harness.performAction("board-brand-palette", {}, { companyId: COMPANY, actor: { type: "agent", agentId: "a", userId: null, canvasBoard: projectBoard } } as any));
    refused(await harness.performAction("board-brand-palette", {}, person({ onBehalfOfUserId: "user-1", onBehalfOfRestricted: true, canvasBoard: projectBoard })));
  });

  it("is declared as a board action on the palette panel, and the manifest may write the theme", () => {
    const slot = manifest.ui?.slots?.find((s) => s.id === "studio-brand-palette");
    expect(slot).toMatchObject({ type: "canvasPanel", exportName: "StudioBrandPalette", boardActions: ["board-brand-palette"] });
    expect(manifest.capabilities).toContain("canvas.theme.write");
  });
});

describe("panel helpers", () => {
  it("maps primary -> blue, secondary -> violet, accent -> amber", () => {
    const reply = paletteReplyFrom({ status: "ok", clientName: "Acme", colors: { primaryColor: "#000001", secondaryColor: "#000002", accentColor: "#000003" } });
    expect(paletteTheme(reply)).toEqual({ colors: { blue: "#000001", violet: "#000002", amber: "#000003" } });
  });

  it("never draws or applies a value that is not #rrggbb", () => {
    const reply = paletteReplyFrom({ status: "ok", colors: { primaryColor: "red;}x{", secondaryColor: "url(x)", accentColor: 5 } });
    expect(reply.status).toBe("empty");
    expect(paletteTheme(reply)).toBeNull();
  });

  it("shows only at edit with setBoardTheme", () => {
    const fn = async () => undefined;
    expect(showPalettePanel("edit", fn)).toBe(true);
    expect(showPalettePanel("comment", fn)).toBe(false);
    expect(showPalettePanel("view", fn)).toBe(false);
    expect(showPalettePanel("edit", undefined)).toBe(false);
  });
});
