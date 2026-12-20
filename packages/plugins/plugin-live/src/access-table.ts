/**
 * Who may do what in Live Build View (access stage A; skill pib-plugin-access-guard).
 * Keys: action key, `tool:<name>`. No permission gate is declared in the kit catalog yet, so every row is open to
 * active members, with the reason written down. The real check sits in the worker (src/worker/authz.ts): the actions
 * need a signed-in, unrestricted person who can read the issue; the tools work only on their run's own issue.
 * Live has no API routes and no data handlers.
 */
import { ANY_MEMBER, type AccessTable } from "@partnersinbiz/pib-plugin-kit";

const PERSON = ANY_MEMBER("A person on an issue they can read; the worker refuses non-users, restricted members and unreadable issues");
const AGENT_TOOL = ANY_MEMBER("Agent tools of the run's own issue; the worker scopes them to the issue the run started on");

export const ACCESS_TABLE: AccessTable = Object.freeze({
  "live.token": PERSON,
  "live.pin": PERSON,
  "live.pins": PERSON,
  "live.frames": PERSON,
  "live.frame": PERSON,
  "tool:live_note": AGENT_TOOL,
  "tool:live_pending_pins": AGENT_TOOL,
  "tool:live_ack_pin": AGENT_TOOL,
});
