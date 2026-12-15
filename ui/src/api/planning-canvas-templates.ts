import type {
  CreatePlanningCanvasTemplate,
  PlanningCanvasBoard,
  PlanningCanvasFromTemplate,
  PlanningCanvasTemplateScope,
  PlanningCanvasTemplateSummary,
} from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/planning-canvases`;

export interface PlanningCanvasFromTemplateRead {
  board: PlanningCanvasBoard;
  templateId: string;
  itemCount: number;
  replayed: boolean;
}

/** Planning Canvas templates (PAR-19772 server; plan PAR-14257 D 7a). Not the UI starters. */
export const planningCanvasTemplatesApi = {
  list: (companyId: string, scope?: PlanningCanvasTemplateScope) =>
    api.get<{ templates: PlanningCanvasTemplateSummary[] }>(`${base(companyId)}/templates${scope ? `?scope=${scope}` : ""}`, {
      cache: "no-store",
    }),

  /** Save a board, or one frame of it (`frameKey`), as a template. */
  saveFromBoard: (companyId: string, boardId: string, body: CreatePlanningCanvasTemplate) =>
    api.post<PlanningCanvasTemplateSummary>(`${base(companyId)}/${encodeURIComponent(boardId)}/templates`, body),

  createBoard: (companyId: string, body: PlanningCanvasFromTemplate) =>
    api.post<PlanningCanvasFromTemplateRead>(`${base(companyId)}/from-template`, body),
};
