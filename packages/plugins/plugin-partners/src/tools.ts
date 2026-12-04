import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";

function schema(required: string[], properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", required, properties, additionalProperties: false };
}

const str = (description: string): JsonSchema => ({ type: "string", description });

const recordType = {
  type: "string",
  enum: ["contact", "company", "deal", "invoice"],
  description: "What is shared: a CRM contact, company or deal, or a Billing invoice.",
} satisfies JsonSchema;

export const PARTNER_TOOLS: PluginToolDeclaration[] = [
  {
    name: "list-links",
    displayName: "List partner links",
    description:
      "Partner links of this company: the other company's Paperclip id, status (pending or active) and who has accepted. Use an active link's id with propose-grant.",
    parametersSchema: schema([], {
      status: { type: "string", enum: ["pending", "active"], description: "Only links in this state. Omit for all." },
    }),
  },
  {
    name: "list-grants",
    displayName: "List record grants",
    description:
      "Named records shared through partner links: outgoing (our records we share) and incoming (shared with us), with status proposed, active or revoked.",
    parametersSchema: schema([], {
      direction: { type: "string", enum: ["outgoing", "incoming"], description: "outgoing: our records shared with a partner. incoming: a partner's records shared with us. Omit for both." },
      status: { type: "string", enum: ["proposed", "active", "revoked"], description: "Only grants in this state. Omit for all." },
      recordType,
    }),
  },
  {
    name: "propose-link",
    displayName: "Propose partner link",
    description: "Propose a link with another Paperclip company. It stays pending until a person at each company accepts it on the Partners page.",
    parametersSchema: schema(["otherCompanyId"], {
      otherCompanyId: str("The other Paperclip company's id (not a CRM id). A person can find it on the Partners page."),
    }),
  },
  {
    name: "propose-grant",
    displayName: "Propose record grant",
    description:
      "Propose sharing one named record of ours with the partner on an active link. Nothing is copied. A person at our company accepts it on the Partners page before the partner sees it.",
    parametersSchema: schema(["linkId", "recordType", "recordId", "granteeCompanyId"], {
      linkId: str("Active link id from list-links."),
      recordType,
      recordId: str("The record's id in the CRM or Billing (the id part of company:<id> or contact:<id>, a deal id, or an invoice id)."),
      granteeCompanyId: str("The partner company's Paperclip id: the other company on the link."),
    }),
  },
  {
    name: "revoke-grant",
    displayName: "Revoke record grant",
    description: "Stop sharing a record. Only the company that owns it can revoke; the CRM or Billing share is removed with it.",
    parametersSchema: schema(["grantId"], {
      grantId: str("Grant id from list-grants (an outgoing grant)."),
    }),
  },
  {
    name: "list-handoffs",
    displayName: "List partner work handoffs",
    description:
      "Cross-company work handoffs on active partner links: outgoing (work we asked a partner to do) and incoming (work a partner asked us to do), with status and linked task ids.",
    parametersSchema: schema([], {
      direction: { type: "string", enum: ["outgoing", "incoming"], description: "outgoing: work we requested from a partner. incoming: work a partner requested from us. Omit for both." },
      status: { type: "string", enum: ["proposed", "active", "completed", "cancelled"], description: "Only handoffs in this state. Omit for all." },
    }),
  },
  {
    name: "propose-handoff",
    displayName: "Propose partner work handoff",
    description:
      "Request specialist work from a linked partner company on an active link. A person at the partner company accepts it on the Partners page, which creates a linked task in their workspace and syncs status back.",
    parametersSchema: schema(["linkId", "providerCompanyId", "title", "description"], {
      linkId: str("Active link id from list-links."),
      providerCompanyId: str("The partner company's Paperclip id that will perform the work."),
      title: str("Concise task title for the partner company."),
      description: str("Self-contained brief: context, deliverable, acceptance criteria, and any Drive/repo links."),
      sourceIssueId: str("Optional originating task id in our company so progress and completion comments sync back to it."),
      priority: { type: "string", enum: ["critical", "high", "medium", "low"], description: "Task priority (defaults to medium)." },
    }),
  },
  {
    name: "post-handoff-update",
    displayName: "Post partner handoff update",
    description:
      "Relay a deliverable link, question, or progress note across an active work handoff to the partner company's linked task.",
    parametersSchema: schema(["handoffId", "message"], {
      handoffId: str("Active handoff id from list-handoffs."),
      message: str("The concise update, question, or deliverable links to relay to the other company's task."),
    }),
  },
  {
    name: "cancel-handoff",
    displayName: "Cancel partner work handoff",
    description: "Cancel a proposed or active work handoff from either the requesting or receiving company.",
    parametersSchema: schema(["handoffId"], {
      handoffId: str("Handoff id from list-handoffs."),
    }),
  },
];
