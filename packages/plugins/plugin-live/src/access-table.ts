/**
 * Who may do what in Live Build View (access stage A; skill pib-plugin-access-guard).
 * Keys: action key, `tool:<name>`. No permission gate is declared in the kit catalog yet, so every row is open to
 * active members, with the reason written down. T6b makes the real check inside the `live.token` worker (the actor
 * must be a user who can read the issue) and may add a catalog gate then. Live has no API routes and no data handlers.
 */
import { ANY_MEMBER, type AccessTable } from "@partnersinbiz/pib-plugin-kit";

const TOKEN = ANY_MEMBER("A person opens a preview of an issue they can read; the worker refuses non-users and unreadable issues (T6b)");
const AGENT_TOOL = ANY_MEMBER("Agent tools of the run's own issue; the worker scopes them to that issue (T6b)");

export const ACCESS_TABLE: AccessTable = Object.freeze({
  "live.token": TOKEN,
  "tool:live_note": AGENT_TOOL,
  "tool:live_pending_pins": AGENT_TOOL,
  "tool:live_ack_pin": AGENT_TOOL,
});
