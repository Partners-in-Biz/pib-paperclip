import type {
  AgentAdapterType,
  CompanyStatus,
  HumanCompanyMembershipRole,
  InstanceUserRole,
  InviteJoinType,
  InviteType,
  JoinRequestStatus,
  JoinRequestType,
  MembershipStatus,
  MemberRestrictionMode,
  PermissionKey,
  PrincipalType,
} from "../constants.js";

export interface CompanyMembership {
  id: string;
  companyId: string;
  principalType: PrincipalType;
  principalId: string;
  status: MembershipStatus;
  membershipRole: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PrincipalPermissionGrant {
  id: string;
  companyId: string;
  principalType: PrincipalType;
  principalId: string;
  permissionKey: PermissionKey;
  scope: Record<string, unknown> | null;
  grantedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AccessUserProfile {
  id: string;
  email: string | null;
  name: string | null;
  image: string | null;
}

export interface CompanyMemberRecord extends CompanyMembership {
  principalType: "user";
  membershipRole: HumanCompanyMembershipRole | null;
  user: AccessUserProfile | null;
  grants: PrincipalPermissionGrant[];
  /** Per-person access flag and lists (PAR-12608 4.2); only sent to callers who may manage members. */
  restricted: boolean;
  restrictedPluginKeys: string[];
  restrictedAgentIds: string[];
  restrictedAllowPersonalConnectors?: boolean;
  removal?: {
    canArchive: boolean;
    reason: string | null;
  };
}

export interface CompanyMembersResponse {
  members: CompanyMemberRecord[];
  access: {
    currentUserRole: HumanCompanyMembershipRole | null;
    canManageMembers: boolean;
    canInviteUsers: boolean;
    canApproveJoinRequests: boolean;
  };
}

export interface ArchiveCompanyMemberResponse {
  member: CompanyMemberRecord;
  reassignedIssueCount: number;
}

export interface Invite {
  id: string;
  companyId: string | null;
  inviteType: InviteType;
  tokenHash: string;
  allowedJoinTypes: InviteJoinType;
  defaultsPayload: Record<string, unknown> | null;
  expiresAt: Date;
  invitedByUserId: string | null;
  revokedAt: Date | null;
  acceptedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type InviteState = "active" | "revoked" | "accepted" | "expired";

/** The mark stored on an invite (PAR-12608 4.2a); null when the invite is unmarked. */
export interface InviteMemberRestriction {
  restricted: true;
  pluginKeys: string[];
  agentIds: string[];
  allowPersonalConnectors?: boolean;
}

export interface CompanyInviteRecord extends Invite {
  companyName: string | null;
  humanRole: HumanCompanyMembershipRole | null;
  inviteMessage: string | null;
  memberRestriction?: InviteMemberRestriction | null;
  /**
   * Set while a join can still use the invite (PAR-13096 point 4): true when
   * `memberRestriction` is the company's restricted default, not a recorded
   * choice. Both fields are omitted when the company's mode cannot be read.
   */
  memberRestrictionIsDefault?: boolean;
  state: InviteState;
  invitedByUser: AccessUserProfile | null;
  relatedJoinRequestId: string | null;
}

export interface CompanyInviteListResponse {
  invites: CompanyInviteRecord[];
  nextOffset: number | null;
}

export interface JoinRequest {
  id: string;
  inviteId: string;
  companyId: string;
  requestType: JoinRequestType;
  status: JoinRequestStatus;
  requestIp: string;
  requestingUserId: string | null;
  requestEmailSnapshot: string | null;
  agentName: string | null;
  adapterType: AgentAdapterType | null;
  capabilities: string | null;
  agentDefaultsPayload: Record<string, unknown> | null;
  claimSecretExpiresAt: Date | null;
  claimSecretConsumedAt: Date | null;
  createdAgentId: string | null;
  approvedByUserId: string | null;
  approvedAt: Date | null;
  rejectedByUserId: string | null;
  rejectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface JoinRequestInviteSummary {
  id: string;
  inviteType: InviteType;
  allowedJoinTypes: InviteJoinType;
  humanRole: HumanCompanyMembershipRole | null;
  inviteMessage: string | null;
  memberRestriction?: InviteMemberRestriction | null;
  /**
   * Set while a join can still use the invite (PAR-13096 point 4): true when
   * `memberRestriction` is the company's restricted default, not a recorded
   * choice. Both fields are omitted when the company's mode cannot be read.
   */
  memberRestrictionIsDefault?: boolean;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  acceptedAt: Date | null;
  invitedByUser: AccessUserProfile | null;
}

export interface JoinRequestRecord extends JoinRequest {
  requesterUser: AccessUserProfile | null;
  approvedByUser: AccessUserProfile | null;
  rejectedByUser: AccessUserProfile | null;
  invite: JoinRequestInviteSummary | null;
}

export interface InstanceUserRoleGrant {
  id: string;
  userId: string;
  role: InstanceUserRole;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminUserDirectoryEntry extends AccessUserProfile {
  isInstanceAdmin: boolean;
  activeCompanyMembershipCount: number;
}

export interface UserCompanyAccessEntry extends CompanyMembership {
  principalType: "user";
  companyName: string | null;
  companyStatus: CompanyStatus | null;
}

export interface UserCompanyAccessResponse {
  user: (AccessUserProfile & {
    isInstanceAdmin: boolean;
  }) | null;
  companyAccess: UserCompanyAccessEntry[];
}

/**
 * What the member-restriction resolver answers for one person in one company.
 * `restricted` is true only when the company's mode is `report` or `enforce`
 * (and the server kill switch is not on) and that person's membership row is
 * flagged, whatever the row's status.
 */
export interface MemberRestriction {
  restricted: boolean;
  mode: MemberRestrictionMode;
  pluginKeys: string[];
  agentIds: string[];
  allowPersonalConnectors?: boolean;
}

/**
 * A company membership as a signed-in actor carries it (`actor.memberships`,
 * `actor.onBehalfOfMemberships`, the responsible-user snapshot). Every loader
 * fills `restricted` and `restrictionMode` with the resolver's answer at load
 * time, so a loader that leaves them out does not compile. A membership that
 * still lacks them at run time (an actor built by hand) is "unknown": the
 * resolver reads the database, it never assumes "not restricted".
 */
export interface ActorCompanyMembership {
  companyId: string;
  membershipRole?: string | null;
  status?: string;
  restricted: boolean;
  restrictionMode: MemberRestrictionMode;
  restrictedAllowPersonalConnectors?: boolean;
}

/** One entry of the signed-in person's own session data, per company he belongs to. */
export interface SessionMemberRestriction {
  companyId: string;
  restricted: boolean;
  mode: MemberRestrictionMode;
  allowPersonalConnectors?: boolean;
}
