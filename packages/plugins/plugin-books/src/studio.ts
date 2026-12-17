/**
 * Books' side of the Studio bridge (PAR-20665 plan (b), PAR-20678): the page's Studio panel reads and links Studio
 * files for one person, over the kit's bridge helpers (pib-plugin-kit studio-bridge.ts).
 *
 * - People only. An agent key or a run is refused: agents use Studio's own `studio-*` tools.
 * - The restriction is core's answer for the acting person (`actingRestriction`). With no answer
 *   (`unavailable`) nothing is emitted: refused with `MEMBER_RESTRICTION_UNAVAILABLE`, as core does.
 * - The client scope comes from the Books row (book or pen name) in this company, never from the browser.
 * - Reads, link and models only. No spend path here.
 */
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import {
  actingRestriction,
  MEMBER_RESTRICTION_UNAVAILABLE,
  refusalOf,
  registerStudioBridgeReplies,
  requestStudioAssetUrls,
  requestStudioAssets,
  requestStudioLink,
  requestStudioModels,
  STUDIO_BRIDGE_TARGETS,
  type StudioBridgeClient,
  type StudioBridgeResult,
  type StudioBridgeTarget,
  type StudioBridgeTargetType,
} from "@partnersinbiz/pib-plugin-kit";
import { getBook, getPenName } from "./db.js";

export const STUDIO_ACTIONS = ["studio.assets", "studio.asset-urls", "studio.link", "studio.models"] as const;
/** Refusal code for an agent key or a run on a person-only action. */
export const STUDIO_PERSON_ONLY = "STUDIO_PERSON_ONLY";

type Handler = (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>;
type Register = (key: string, handler: Handler) => void;

export interface StudioBridgeBooksDeps {
  /** The client of a Books row in this company; `undefined` when there is no such row. */
  clientOf: (ctx: PluginContext, companyId: string, target: { type: StudioBridgeTargetType; id: string }) => Promise<StudioBridgeClient | null | undefined>;
}

const asClient = (row: { clientKind: string | null; clientRef: string | null }): StudioBridgeClient | null =>
  row.clientRef ? { kind: row.clientKind === "contact" ? "contact" : "company", ref: row.clientRef } : null;

export const DEFAULT_STUDIO_BOOKS_DEPS: StudioBridgeBooksDeps = {
  async clientOf(ctx, companyId, target) {
    const row = target.type === "book" ? await getBook(ctx, companyId, target.id) : await getPenName(ctx, companyId, target.id);
    return row ? asClient(row) : undefined;
  },
};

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

/** Registers the four bridge actions on the Books access guard (`register` is `guard.action`). */
export function registerStudioActions(ctx: PluginContext, register: Register, deps: StudioBridgeBooksDeps = DEFAULT_STUDIO_BOOKS_DEPS): void {
  registerStudioBridgeReplies(ctx);

  const bridged = (key: (typeof STUDIO_ACTIONS)[number], run: (target: StudioBridgeTarget, p: Record<string, unknown>) => Promise<unknown>, scoped = true) =>
    register(key, async (params, context) => {
      try {
        const p = params && typeof params === "object" && !Array.isArray(params) ? params : {};
        const me = personOf(context);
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
  bridged("studio.models", async (t) => answerOf(await requestStudioModels(ctx, t)), false);
}
