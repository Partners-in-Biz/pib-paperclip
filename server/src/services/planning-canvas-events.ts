import { EventEmitter } from "node:events";
import type { PlanningCanvasItem, PlanningCanvasTheme } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

/**
 * In-process Planning Canvas event bus (plan PAR-13925 B.2, E). The ops engine
 * publishes here only after its transaction commits; the realtime hub (C11)
 * subscribes per board. Assumes one API process, like `live-events.ts` (Q13).
 * Canvas events stay off `LIVE_EVENT_TYPES`: they fan out per board, not per
 * company, and carry item bodies the company stream must not see.
 */

export type PlanningCanvasEventActor =
  | { type: "user"; id: string }
  | { type: "agent"; id: string }
  | { type: "guest"; id: string; label?: string };

export interface PlanningCanvasOpsAppliedEvent {
  type: "ops.applied";
  companyId: string;
  boardId: string;
  revision: number;
  actor: PlanningCanvasEventActor;
  /** Every item the batch changed, including connectors taken along by delete/restore. */
  items: PlanningCanvasItem[];
  /** Tombstones purged in the batch transaction; `purgedThroughRevision` moved with them. */
  purgedThroughRevision: number;
}

/**
 * Who may open the board may have changed (C3 sharing, archive, restore,
 * delete, grant revoke, grant allowed again). The realtime hub (C11) re-resolves every socket of
 * the board on it (plan E, revocation (a)). Carries no board content.
 */
export interface PlanningCanvasAccessChangedEvent {
  type: "access.changed";
  companyId: string;
  boardId: string;
  reason: "sharing" | "archived" | "restored" | "deleted" | "grant_revoked" | "grant_allowed" | "partner_share" | "invite_link";
}

/**
 * Engage results or reactions changed (PAR-21337, check 3, Q-4d): open boards
 * fetch the results again. Coalesced to one per 3 s per session or item, and
 * carries only the session id or the item key: no actor, answer, mode or count.
 */
export interface PlanningCanvasEngageChangedEvent {
  type: "engage.changed";
  companyId: string;
  boardId: string;
  sessionId?: string;
  itemKey?: string;
}

/** The board's theme or the company palette it falls back to changed (PAR-21340). Carries the new theme so open tabs need no refetch. */
export interface PlanningCanvasThemeChangedEvent {
  type: "theme.changed";
  companyId: string;
  boardId: string;
  /** The board's own theme (null = cleared) and the effective palette; both are readable by anyone who can open the board. */
  theme: PlanningCanvasTheme | null;
  palette: PlanningCanvasTheme | null;
}

export type PlanningCanvasEvent = PlanningCanvasOpsAppliedEvent | PlanningCanvasAccessChangedEvent | PlanningCanvasEngageChangedEvent | PlanningCanvasThemeChangedEvent;
export type PlanningCanvasEventListener = (event: PlanningCanvasEvent) => void;

const emitter = new EventEmitter();
emitter.setMaxListeners(0);
const allBoards = Symbol("all-planning-canvas-events");

function deliver(channel: string | symbol, event: PlanningCanvasEvent) {
  for (const listener of emitter.listeners(channel) as PlanningCanvasEventListener[]) {
    try {
      listener(event);
    } catch (err) {
      // A broken subscriber must never fail the write that already committed.
      logger.warn({ err, boardId: event.boardId, type: event.type }, "planning canvas event listener failed");
    }
  }
}

/** Call only after the writing transaction has committed. */
export function publishPlanningCanvasEvent(event: PlanningCanvasEvent) {
  deliver(event.boardId, event);
  deliver(allBoards, event);
}

export function subscribePlanningCanvasBoard(boardId: string, listener: PlanningCanvasEventListener) {
  emitter.on(boardId, listener);
  return () => {
    emitter.off(boardId, listener);
  };
}

export function subscribeAllPlanningCanvasEvents(listener: PlanningCanvasEventListener) {
  emitter.on(allBoards, listener);
  return () => {
    emitter.off(allBoards, listener);
  };
}
