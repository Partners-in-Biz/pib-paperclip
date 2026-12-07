import { logger } from "../middleware/logger.js";

/**
 * Kill switches of Planning Canvas phase 2 (plan PAR-14257, C "Stage 0"). Same
 * pattern as `planningCanvasAgentGrantsOn`: read from the environment on every
 * call (never cached), on only for `on`, `true` or `1`, and a throw means off.
 * `PLANNING_CANVAS_GUESTS` is deliberately not here (no decision yet).
 */
export const PLANNING_CANVAS_CHAT_ENV = "PLANNING_CANVAS_CHAT";
export const PLANNING_CANVAS_FLOWS_ENV = "PLANNING_CANVAS_FLOWS";
export const PLANNING_CANVAS_ENGAGE_ENV = "PLANNING_CANVAS_ENGAGE";
/** Web link previews fetched by the server (plan PAR-14389 C.5, D3). On by default; set to off/false/0 to disable. */
export const PLANNING_CANVAS_UNFURL_ENV = "PLANNING_CANVAS_UNFURL";

const FLAG_ON_VALUES = new Set(["on", "true", "1"]);
const FLAG_OFF_VALUES = new Set(["off", "false", "0"]);

function switchOn(name: string): boolean {
  try {
    const raw = process.env[name];
    return typeof raw === "string" && FLAG_ON_VALUES.has(raw.trim().toLowerCase());
  } catch (err) {
    logger.warn({ err, switch: name }, "planning canvas switch unreadable; treating it as off");
    return false;
  }
}

function switchOnByDefault(name: string): boolean {
  try {
    const raw = process.env[name];
    if (typeof raw !== "string" || raw.trim() === "") return true;
    return !FLAG_OFF_VALUES.has(raw.trim().toLowerCase());
  } catch (err) {
    logger.warn({ err, switch: name }, "planning canvas switch unreadable; treating it as off");
    return false;
  }
}

export const planningCanvasChatOn = () => switchOn(PLANNING_CANVAS_CHAT_ENV);
export const planningCanvasFlowsOn = () => switchOn(PLANNING_CANVAS_FLOWS_ENV);
export const planningCanvasEngageOn = () => switchOn(PLANNING_CANVAS_ENGAGE_ENV);
export const planningCanvasUnfurlOn = () => switchOnByDefault(PLANNING_CANVAS_UNFURL_ENV);
