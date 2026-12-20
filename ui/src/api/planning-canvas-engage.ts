import type {
  CreatePlanningCanvasEngageSession,
  PlanningCanvasEngageAnswerValue,
  PlanningCanvasEngageResults,
  PlanningCanvasEngageSession,
  PlanningCanvasReactionEmoji,
  PlanningCanvasReactionGroup,
} from "@paperclipai/shared";
import { PLANNING_CANVAS_ENGAGE_ERROR_CODES } from "@paperclipai/shared";
import { ApiError, api } from "./client";

const base = (companyId: string, boardId: string) =>
  `/companies/${encodeURIComponent(companyId)}/planning-canvases/${encodeURIComponent(boardId)}/engage`;

/** The engage routes answer `{ error, details: { code } }`; read `details.code` first. */
export function engageErrorCode(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  const details = err.body && typeof err.body === "object" ? (err.body as { details?: unknown }).details : undefined;
  const code = details && typeof details === "object" ? (details as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : err.code;
}

/** True when the server says engage is switched off. */
export const isEngageOff = (err: unknown) => engageErrorCode(err) === PLANNING_CANVAS_ENGAGE_ERROR_CODES.disabled;

/** Planning Canvas engage: sessions, answers, results and reactions (PAR-21337 server; plan PAR-14257 D 15a). */
export const planningCanvasEngageApi = {
  /** Edit access. Starts a session on a poll node. */
  createSession: (companyId: string, boardId: string, body: CreatePlanningCanvasEngageSession) =>
    api.post<{ session: PlanningCanvasEngageSession }>(`${base(companyId, boardId)}/sessions`, body),
  closeSession: (companyId: string, boardId: string, sessionId: string) =>
    api.post<{ session: PlanningCanvasEngageSession }>(`${base(companyId, boardId)}/sessions/${encodeURIComponent(sessionId)}/close`, {}),
  /** Comment access. */
  answer: (companyId: string, boardId: string, sessionId: string, answer: PlanningCanvasEngageAnswerValue) =>
    api.post<{ ok: true }>(`${base(companyId, boardId)}/sessions/${encodeURIComponent(sessionId)}/answer`, { answer }),
  results: (companyId: string, boardId: string, sessionId: string) =>
    api.get<PlanningCanvasEngageResults>(`${base(companyId, boardId)}/sessions/${encodeURIComponent(sessionId)}/results`, { cache: "no-store" }),
  reactions: (companyId: string, boardId: string) =>
    api.get<{ reactions: PlanningCanvasReactionGroup[] }>(`${base(companyId, boardId)}/reactions`, { cache: "no-store" }),
  addReaction: (companyId: string, boardId: string, itemKey: string, emoji: PlanningCanvasReactionEmoji) =>
    api.post<{ ok: true }>(`${base(companyId, boardId)}/reactions`, { itemKey, emoji }),
  removeReaction: (companyId: string, boardId: string, itemKey: string, emoji: PlanningCanvasReactionEmoji) =>
    api.delete<{ ok: true }>(`${base(companyId, boardId)}/reactions`, { itemKey, emoji }),
};
