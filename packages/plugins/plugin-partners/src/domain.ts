export class PartnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PartnerError";
  }
}

export type LinkStatus = "pending" | "active";
export type GrantStatus = "proposed" | "active";
export type ShareRecordType = "contact" | "company" | "deal" | "invoice";
export type HandoffStatus = "proposed" | "active" | "completed" | "cancelled";
export type HandoffPriority = "critical" | "high" | "medium" | "low";
export type InviteStatus = "open" | "accepted" | "revoked";

export function orderCompanies(left: string, right: string): [string, string] {
  if (left === right) throw new PartnerError("A company cannot link to itself");
  return left < right ? [left, right] : [right, left];
}

export function linkStatus(acceptedA: boolean, acceptedB: boolean): LinkStatus {
  return acceptedA && acceptedB ? "active" : "pending";
}

export function proposeGrant(input: { linkStatus: LinkStatus; recordId: string; recordType: ShareRecordType }): {
  recordId: string;
  recordType: ShareRecordType;
  status: "proposed";
  copiedRecord: null;
} {
  if (input.linkStatus !== "active") throw new PartnerError("Both companies must accept the link before a grant");
  return { recordId: input.recordId, recordType: input.recordType, status: "proposed", copiedRecord: null };
}

export function acceptGrant(input: {
  linkStatus: LinkStatus;
  sourceCompanyId: string;
  actorCompanyId: string;
  recordId: string;
  recordType: ShareRecordType;
}): { recordId: string; recordType: ShareRecordType; status: "active"; copiedRecord: null } {
  if (input.linkStatus !== "active") throw new PartnerError("Both companies must accept the link before a grant");
  if (input.actorCompanyId !== input.sourceCompanyId) {
    throw new PartnerError("Only the company that owns the record can accept the grant");
  }
  return { recordId: input.recordId, recordType: input.recordType, status: "active", copiedRecord: null };
}

export function assertRecordType(value: string): ShareRecordType {
  if (value !== "contact" && value !== "company" && value !== "deal" && value !== "invoice") {
    throw new PartnerError("Record type must be contact, company, deal, or invoice");
  }
  return value;
}

export function assertHandoffPriority(value: string): HandoffPriority {
  if (value !== "critical" && value !== "high" && value !== "medium" && value !== "low") {
    throw new PartnerError("priority must be critical, high, medium, or low");
  }
  return value;
}

export function proposeHandoff(input: { linkStatus: LinkStatus; title: string }): { title: string; status: "proposed" } {
  if (input.linkStatus !== "active") throw new PartnerError("Both companies must accept the link before handing off work");
  const title = input.title.trim();
  if (!title) throw new PartnerError("title is required");
  return { title, status: "proposed" };
}

export function acceptHandoff(input: {
  linkStatus: LinkStatus;
  providerCompanyId: string;
  actorCompanyId: string;
  status: HandoffStatus;
}): { status: "active" } {
  if (input.linkStatus !== "active") throw new PartnerError("Both companies must accept the link before accepting a handoff");
  if (input.actorCompanyId !== input.providerCompanyId) {
    throw new PartnerError("Only the receiving partner company can accept a work handoff");
  }
  if (input.status !== "proposed") throw new PartnerError(`Cannot accept a handoff in status ${input.status}`);
  return { status: "active" };
}

export function cancelHandoff(input: {
  requesterCompanyId: string;
  providerCompanyId: string;
  actorCompanyId: string;
  status: HandoffStatus;
}): { status: "cancelled" } {
  if (input.actorCompanyId !== input.requesterCompanyId && input.actorCompanyId !== input.providerCompanyId) {
    throw new PartnerError("This workspace is not on that handoff");
  }
  if (input.status === "completed" || input.status === "cancelled") {
    throw new PartnerError(`Cannot cancel a handoff that is already ${input.status}`);
  }
  return { status: "cancelled" };
}

export function validateInviteAccept(input: {
  inviterCompanyId: string;
  acceptorCompanyId: string;
  status: InviteStatus;
  expiresAt: string | Date;
  now?: Date;
}): { status: "accepted" } {
  if (input.status === "accepted") throw new PartnerError("This partner invite has already been used");
  if (input.status === "revoked") throw new PartnerError("This partner invite was revoked");
  if (input.inviterCompanyId === input.acceptorCompanyId) {
    throw new PartnerError("A company cannot accept its own partner invite");
  }
  const expiresMs = input.expiresAt instanceof Date ? input.expiresAt.getTime() : Date.parse(String(input.expiresAt));
  const nowMs = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    throw new PartnerError("This partner invite has expired");
  }
  return { status: "accepted" };
}

export function validateCrmBinding(input: {
  linkStatus: LinkStatus;
  linkCompanyAId: string;
  linkCompanyBId: string;
  actorCompanyId: string;
  crmCompanyId: string;
}): { crmCompanyId: string; partnerCompanyId: string } {
  if (input.actorCompanyId !== input.linkCompanyAId && input.actorCompanyId !== input.linkCompanyBId) {
    throw new PartnerError("This workspace is not on that link");
  }
  if (input.linkStatus !== "active") {
    throw new PartnerError("Both companies must accept the link before binding a CRM company");
  }
  const crmCompanyId = input.crmCompanyId.trim();
  if (!crmCompanyId) throw new PartnerError("crmCompanyId is required");
  const partnerCompanyId = input.actorCompanyId === input.linkCompanyAId ? input.linkCompanyBId : input.linkCompanyAId;
  return { crmCompanyId, partnerCompanyId };
}
