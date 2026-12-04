import { and, eq, inArray } from "drizzle-orm";
import { agents, authUsers, companyMemberships, type Db } from "@paperclipai/db";

export interface ResolvedUserAuthor {
  name: string | null;
  email: string | null;
  role: string | null;
}

export interface ResolvedAgentAuthor {
  name: string | null;
}

export interface ResolvedCommentAuthors {
  users: Map<string, ResolvedUserAuthor>;
  agents: Map<string, ResolvedAgentAuthor>;
}

export interface ResolvedCommentAuthorFields {
  authorName?: string;
  authorEmail?: string;
  authorRole?: string;
}

function uniqueNonEmptyIds(values?: Iterable<string | null | undefined>): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

function cleanString(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Batch-resolves human user profiles (name, email, company membership role) and
 * agent names for comment/message attribution so agents never have to guess who
 * wrote a comment from an opaque UUID.
 */
export async function resolveCommentAuthors(
  db: Db,
  companyId: string,
  input: {
    userIds?: Iterable<string | null | undefined>;
    agentIds?: Iterable<string | null | undefined>;
  },
): Promise<ResolvedCommentAuthors> {
  const userIds = uniqueNonEmptyIds(input.userIds);
  const agentIds = uniqueNonEmptyIds(input.agentIds);
  const [userRows, agentRows] = await Promise.all([
    userIds.length > 0
      ? db
          .select({
            id: authUsers.id,
            name: authUsers.name,
            email: authUsers.email,
            role: companyMemberships.membershipRole,
          })
          .from(authUsers)
          .leftJoin(
            companyMemberships,
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, authUsers.id),
            ),
          )
          .where(inArray(authUsers.id, userIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds)))
      : Promise.resolve([]),
  ]);

  const users = new Map<string, ResolvedUserAuthor>();
  for (const row of userRows) {
    users.set(row.id, {
      name: cleanString(row.name),
      email: cleanString(row.email),
      role: cleanString(row.role),
    });
  }
  const agentMap = new Map<string, ResolvedAgentAuthor>();
  for (const row of agentRows) {
    agentMap.set(row.id, { name: cleanString(row.name) });
  }
  return { users, agents: agentMap };
}

/**
 * Returns optional `authorName` / `authorEmail` / `authorRole` fields for a
 * comment row when resolved, omitting unset keys to keep payloads compact and
 * backward-compatible with synthetic test IDs.
 */
export function commentAuthorFields(
  resolved: ResolvedCommentAuthors,
  row: { authorAgentId?: string | null; authorUserId?: string | null },
): ResolvedCommentAuthorFields {
  if (row.authorAgentId) {
    const agent = resolved.agents.get(row.authorAgentId);
    return agent?.name ? { authorName: agent.name } : {};
  }
  if (row.authorUserId) {
    const user = resolved.users.get(row.authorUserId);
    if (!user) return {};
    return {
      ...(user.name ? { authorName: user.name } : {}),
      ...(user.email ? { authorEmail: user.email } : {}),
      ...(user.role ? { authorRole: user.role } : {}),
    };
  }
  return {};
}
