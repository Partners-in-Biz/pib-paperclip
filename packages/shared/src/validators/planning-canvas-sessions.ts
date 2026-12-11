import { z } from "zod";
import { PLANNING_CANVAS_PARTNER_ACCESS } from "../types/planning-canvas.js";

export const createPlanningCanvasInviteLinkSchema = z.object({
  label: z.string().trim().min(1).max(160).default("Client session"),
  access: z.enum(PLANNING_CANVAS_PARTNER_ACCESS).default("edit"),
  allowVoice: z.boolean().default(true),
  /** Optional relative lifetime in hours (e.g. 24, 168). Null/omitted means no expiry until revoked. */
  expiresInHours: z.number().int().min(1).max(24 * 365).nullable().optional(),
});
export type CreatePlanningCanvasInviteLink = z.infer<typeof createPlanningCanvasInviteLinkSchema>;

export const startPlanningCanvasSessionSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  inviteLinkId: z.string().uuid().nullable().optional(),
});
export type StartPlanningCanvasSession = z.infer<typeof startPlanningCanvasSessionSchema>;

export const endPlanningCanvasSessionSchema = z.object({
  summary: z.string().trim().max(4000).nullable().optional(),
});
export type EndPlanningCanvasSession = z.infer<typeof endPlanningCanvasSessionSchema>;

export const linkPlanningCanvasAttendeeCrmSchema = z.object({
  crmContactId: z.string().trim().min(1).max(200).nullable().optional(),
  crmContactName: z.string().trim().min(1).max(200).nullable().optional(),
  crmCompanyId: z.string().trim().min(1).max(200).nullable().optional(),
  crmCompanyName: z.string().trim().min(1).max(200).nullable().optional(),
  crmActivityId: z.string().trim().min(1).max(200).nullable().optional(),
});
export type LinkPlanningCanvasAttendeeCrm = z.infer<typeof linkPlanningCanvasAttendeeCrmSchema>;

export const joinPlanningCanvasGuestSchema = z.object({
  name: z.string().trim().min(1, "Please enter your name").max(120),
  email: z.string().trim().email("Please enter a valid email address").max(254),
});
export type JoinPlanningCanvasGuest = z.infer<typeof joinPlanningCanvasGuestSchema>;
