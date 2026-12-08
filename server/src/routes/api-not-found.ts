import type { Request, Response } from "express";

/**
 * The answer to an `/api` path no router handles. Mounted last under `/api` in
 * `app.ts`; a handler that does not exist for a caller (`next()`) ends here.
 */
export function apiRouteNotFound(_req: Request, res: Response): void {
  res.status(404).json({ error: "API route not found" });
}
