/**
 * Books' side of the Studio bridge (PAR-20665 plan (b), PAR-20678): the page's Studio panel reads and links Studio
 * files for one person, over the kit's bridge helpers (pib-plugin-kit studio-bridge.ts).
 *
 * - People only. An agent key or a run is refused: agents use Studio's own `studio-*` tools.
 * - The restriction is core's answer for the acting person (`actingRestriction`). With no answer
 *   (`unavailable`) nothing is emitted: refused with `MEMBER_RESTRICTION_UNAVAILABLE`, as core does.
 * - The client scope comes from the Books row (book or pen name) in this company, never from the browser.
 * - Estimate and generate (PAR-20679) run Studio's own page path, cap and ledger. Generate is behind the
 *   `studioGenerateFromBooks` instance setting (default off) and carries the page's one request id per confirm, so a
 *   retry replays the first result instead of spending twice.
 */
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import {
  actingRestriction,
  MEMBER_RESTRICTION_UNAVAILABLE,
  refusalOf,
  registerStudioBridgeReplies,
  requestStudioAssetUrls,
  requestStudioAssets,
  requestStudioEstimate,
  requestStudioGenerate,
  requestStudioLink,
  requestStudioModels,
  studioGenerateRequestOf,
  STUDIO_BRIDGE_TARGETS,
  type StudioBridgeClient,
  type StudioBridgeResult,
  type StudioBridgeTarget,
  type StudioBridgeTargetType,
} from "@partnersinbiz/pib-plugin-kit";
import { loadBooksSettings } from "./config.js";
import { getBook, getPenName } from "./db.js";

export const STUDIO_ACTIONS = ["studio.assets", "studio.asset-urls", "studio.link", "studio.models", "studio.estimate", "studio.generate"] as const;
/** Refusal code for an agent key or a run on a person-only action. */
export const STUDIO_PERSON_ONLY = "STUDIO_PERSON_ONLY";
/** Refusal code for `studio.generate` while the `studioGenerateFromBooks` switch is off. */
export const STUDIO_GENERATE_OFF = "STUDIO_GENERATE_OFF";

type Handler = (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>;
type Register = (key: string, handler: Handler) => void;

export interface StudioBridgeBooksDeps {
  /** The client of a Books row in this company; `undefined` when there is no such row. */
  clientOf: (ctx: PluginContext, companyId: string, target: { type: StudioBridgeTargetType; id: string }) => Promise<StudioBridgeClient | null | undefined>;
  /** The `studioGenerateFromBooks` switch for this company. Anything but a saved `true` is off. */
  generateEnabled: (ctx: PluginContext, companyId: string) => Promise<boolean>;
}

const asClient = (row: { clientKind: string | null; clientRef: string | null }): StudioBridgeClient | null =>
  row.clientRef ? { kind: row.clientKind === "contact" ? "contact" : "company", ref: row.clientRef } : null;

export const DEFAULT_STUDIO_BOOKS_DEPS: StudioBridgeBooksDeps = {
  async clientOf(ctx, companyId, target) {
    const row = target.type === "book" ? await getBook(ctx, companyId, target.id) : await getPenName(ctx, companyId, target.id);
    return row ? asClient(row) : undefined;
  },
  generateEnabled: async (ctx, companyId) => (await loadBooksSettings(ctx, companyId)).studioGenerateFromBooks,
};

/** The page's request id, a UUID with or without dashes, as the bridge carries it. */
function requestIdOf(value: unknown): string {
  const id = typeof value === "string" ? value.replace(/-/g, "") : "";
  if (!/^[a-z0-9]{8,64}$/i.test(id)) throw new Refused("bad_request", "Press Estimate again: this confirm has no request id.");
  return id;
}

function requestOf(p: Record<string, unknown>) {
  const req = studioGenerateRequestOf(p.request);
  if (!req) throw new Refused("bad_request", "Pick a model and write a prompt first.");
  return req;
}

class Refused extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function targetOf(value: unknown): { type: StudioBridgeTargetType; id: string } {
  const t = (value ?? {}) as { type?: unknown; id?: unknown };
  if (!(STUDIO_BRIDGE_TARGETS as readonly unknown[]).includes(t.type) || typeof t.id !== "string" || !t.id.trim()) {
    throw new Refused("bad_request", "Pick a book or a pen name first.");
  }
  return { type: t.type as StudioBridgeTargetType, id: t.id.trim() };
}

/** The person on a page call, as the host proved it. Throws a refusal for agents and for a missing restriction answer. */
function personOf(context: PluginPerformActionContext): { companyId: string; userId: string; restriction: "restricted" | "unrestricted" } {
  const actor = context.actor;
  if (actor.type !== "user" || !actor.userId) throw new Refused(STUDIO_PERSON_ONLY, "The Studio panel is for people. Agents use the studio-* tools.");
  const companyId = context.companyId ?? actor.companyId;
  if (!companyId) throw new Refused("bad_request", "Company is required.");
  const restriction = actingRestriction(actor);
  if (restriction === "unavailable") throw new Refused(MEMBER_RESTRICTION_UNAVAILABLE, "Paperclip couldn't check your access just now, so Studio stays closed. Try again in a moment.");
  return { companyId, userId: String(actor.userId), restriction };
}

/** Studio's answer as the page reads it: the data, or a refusal with the typed reason as its code. */
function answerOf<T>(result: StudioBridgeResult<T>): T | ReturnType<typeof refusalOf> {
  if (result.status === "answered") return result.data;
  if (result.status === "no_ack") return refusalOf({ code: "no_ack", message: "Studio didn't answer in time. Press Retry in a moment." });
  return refusalOf({ code: result.reason, message: result.hint ?? "Studio refused this request." });
}

/** Registers the six bridge actions on the Books access guard (`register` is `guard.action`). */
export function registerStudioActions(ctx: PluginContext, register: Register, partial: Partial<StudioBridgeBooksDeps> = {}): void {
  const deps: StudioBridgeBooksDeps = { ...DEFAULT_STUDIO_BOOKS_DEPS, ...partial };
  registerStudioBridgeReplies(ctx);

  const bridged = (key: (typeof STUDIO_ACTIONS)[number], run: (target: StudioBridgeTarget, p: Record<string, unknown>) => Promise<unknown>, scoped = true, gate?: (companyId: string) => Promise<void>) =>
    register(key, async (params, context) => {
      try {
        const p = params && typeof params === "object" && !Array.isArray(params) ? params : {};
        const me = personOf(context);
        if (gate) await gate(me.companyId);
        let client: StudioBridgeClient | null = null;
        if (scoped) {
          const found = await deps.clientOf(ctx, me.companyId, targetOf(p.target));
          if (found === undefined) throw new Refused("not_found", "That book or pen name was not found in this company.");
          client = found;
        }
        return await run({ ...me, client }, p);
      } catch (error) {
        if (error instanceof Refused) return refusalOf(error);
        throw error;
      }
    });

  bridged("studio.assets", async (t, p) => {
    // "Linked here" lists the row's own links; "Library" lists everything in the row's client (or own work).
    const target = p.linkedOnly === true ? targetOf(p.target) : null;
    const kind = p.kind === "image" || p.kind === "video" || p.kind === "audio" ? p.kind : null;
    return answerOf(await requestStudioAssets(ctx, { ...t, query: { kind, search: typeof p.search === "string" ? p.search : null, target, limit: Number(p.limit) || undefined } }));
  });
  bridged("studio.asset-urls", async (t, p) => {
    const ids = Array.isArray(p.assetIds) ? p.assetIds.filter((id): id is string => typeof id === "string") : [];
    return answerOf(await requestStudioAssetUrls(ctx, { ...t, assetIds: ids }));
  });
  bridged("studio.link", async (t, p) =>
    answerOf(await requestStudioLink(ctx, { ...t, assetId: typeof p.assetId === "string" ? p.assetId : "", target: targetOf(p.target) })),
  );
  // The page hides its Generate panel from `generateEnabled`, so one read serves both (T4b, PAR-20683).
  bridged("studio.models", async (t) => {
    const answer = answerOf(await requestStudioModels(ctx, t));
    return "models" in (answer as object) ? { ...(answer as object), generateEnabled: await deps.generateEnabled(ctx, t.companyId) } : answer;
  }, false);

  // Spend (PAR-20679): the estimate is free and always open; generate waits for the switch, then Studio's own checks.
  bridged("studio.estimate", async (t, p) => answerOf(await requestStudioEstimate(ctx, { ...t, request: requestOf(p) })));
  bridged(
    "studio.generate",
    async (t, p) => {
      const result = await requestStudioGenerate(ctx, {
        ...t,
        requestId: requestIdOf(p.requestId),
        request: requestOf(p),
        expectedCredits: Number(p.expectedCredits),
        target: targetOf(p.target),
      });
      // No reply in 25 s is not "Studio is off": the request may be running, and a retry with this id replays it.
      if (result.status === "no_ack") return refusalOf({ code: "no_ack", message: "Studio is still working on it. Press Refresh in a moment." });
      return answerOf(result);
    },
    true,
    async (companyId) => {
      if (!(await deps.generateEnabled(ctx, companyId))) {
        throw new Refused(STUDIO_GENERATE_OFF, "Generating in Studio from Books is switched off for now. Use the Studio page, or ask an owner to turn on \"Generate in Studio from Books\" in the Books settings.");
      }
    },
  );
}
