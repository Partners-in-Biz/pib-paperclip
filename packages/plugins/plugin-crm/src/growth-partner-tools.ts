/**
 * Growth Partner tool declarations and the board route (PAR-19347 T1). Declarations only: the handlers are in
 * growth-partners-store.ts.
 */
import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { ONBOARDING_CAP, STAGES } from "./growth-partners.js";

/** `GET /growth-partners?companyId=<id>[&includeExited=1]`, board auth, CRM settings("view") (`api:growth-partners`). */
export const GROWTH_PARTNERS_ROUTE = {
  routeKey: "growth-partners",
  method: "GET",
  path: "/growth-partners",
  auth: "board",
  capability: "api.routes.register",
  companyResolution: { from: "query", key: "companyId" },
} as const;

const stageList = STAGES.map((name, i) => `${i} ${name}`).join(", ");

/** The two agent tools (Account Manager / Sales Lead set the stage; the Cockpit tab reads the route). */
export const GROWTH_PARTNER_TOOLS: PluginToolDeclaration[] = [
  {
    name: "growth-partner-set",
    displayName: "Set Growth Partner stage",
    description:
      `Put a client on the Growth Partner programme or move it: stage ${stageList}. Only stage 6 Onboarding counts toward the cap of ${ONBOARDING_CAP}; stage 5 Contract is the waiting line. A move to 6 that makes 4 or more is still saved but answers with a warning (check capacity with the owner). level (A/B/C) alone changes only the level. exit: true takes a client that dropped out off the programme (with a reason); a stage afterwards re-enters it. Setting the same stage and level again changes nothing.`,
    parametersSchema: {
      type: "object",
      required: ["client"],
      additionalProperties: false,
      properties: {
        client: { type: "string", description: "The client: company:<id> or contact:<id> (from find-records)." },
        stage: { type: "integer", minimum: 0, maximum: 9, description: `The stage number: ${stageList}.` },
        level: { type: "string", enum: ["A", "B", "C", ""], description: "The partner level A, B or C; an empty string clears it." } as JsonSchema,
        exit: { type: "boolean", description: "true: the client left the programme (leaves every count). Not together with stage." },
        reason: { type: "string", description: "Why: the exit reason, or a note on the stage move (kept in the stage history)." },
      },
    },
  },
  {
    name: "growth-partner-list",
    displayName: "List Growth Partners",
    description:
      "Every Growth Partner client with its stage, level, linked projects and last month's report status (built and approved by working day 3 of the month after), plus the onboarding count against the cap of 3 and the queued count at stage 5.",
    parametersSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: { includeExited: { type: "boolean", description: "Also list clients that left the programme (they never count)." } },
    },
  },
];

