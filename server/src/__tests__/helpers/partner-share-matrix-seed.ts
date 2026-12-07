import { createHash, randomInt, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import {
  agentApiKeys, agents, approvals, authUsers, boardApiKeys, budgetPolicies, chatEndpoints, companies, companyMemberships,
  companySecrets, goals, heartbeatRuns, issueComments, issues, plugins, projectPartnerShares, projects, toolApplications,
  toolConnections, type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createLocalAgentJwt } from "../../agent-auth-jwt.js";
import { PARTNERS_PLUGIN_KEY } from "../../services/partner-links.js";
import { derivePluginDatabaseNamespace, pluginDatabaseService } from "../../services/plugin-database.js";

/**
 * Seed for the partner-share cross-tenant matrix (PAR-16430, plan PAR-16416 section 6): a host and a
 * partner company with an active Partners link and an active project share, host content carrying marker
 * strings, and the four partner credentials the matrix runs.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARTNERS_PACKAGE_ROOT = path.resolve(__dirname, "../../../../packages/plugins/plugin-partners");

/** Installs the Partners plugin row and applies its real migrations (001_partners.sql onward). */
export async function installPartnersPlugin(db: Db) {
  const manifest = {
    id: PARTNERS_PLUGIN_KEY, apiVersion: 1, version: "0.0.0-matrix", displayName: "Partners",
    description: "cross-tenant matrix fixture", author: "Paperclip", categories: ["automation"],
    capabilities: ["database.namespace.migrate", "database.namespace.read", "database.namespace.write"],
    entrypoints: { worker: "./dist/worker.js" },
    database: { namespaceSlug: "partners", migrationsDir: "migrations", coreReadTables: ["heartbeat_runs"] },
  } as PaperclipPluginManifestV1;
  const [row] = await db.insert(plugins).values({
    pluginKey: manifest.id, packageName: "@partnersinbiz/plugin-partners", version: manifest.version,
    apiVersion: 1, categories: manifest.categories, manifestJson: manifest, status: "installed", installOrder: 1,
  }).returning();
  await pluginDatabaseService(db).applyMigrations(row!.id, manifest, PARTNERS_PACKAGE_ROOT);
  await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, row!.id));
  return { pluginId: row!.id, namespace: derivePluginDatabaseNamespace(manifest.id, manifest.database!.namespaceSlug) };
}

const issuePrefix = (letter: string) => `${letter}${randomUUID().replaceAll("-", "").slice(0, 7).toUpperCase()}`;

export type MatrixCredential = { name: string; headers: Record<string, string> };

/**
 * The partner company and its four credentials (plan 5.2, the kinds marked M). Built once: better-auth
 * rate-limits sign-in, and the matrix checks before and after each route file that all four still work.
 */
export async function seedPartner(db: Db, options: { origin: string; humanSession: (userId: string) => Promise<string> }) {
  const tag = randomUUID().slice(0, 8);
  const now = new Date();
  const [partner] = await db.insert(companies).values({ name: `Partner ${tag}`, issuePrefix: issuePrefix("P") }).returning();
  const partnerId = partner!.id, partnerUser = `partner-${tag}`;
  await db.insert(authUsers).values({ id: partnerUser, name: "Partner person", email: `partner-${tag}@example.test`,
    emailVerified: true, createdAt: now, updatedAt: now });
  await db.insert(companyMemberships).values({ companyId: partnerId, principalType: "user", principalId: partnerUser,
    membershipRole: "owner", status: "active" });
  const [partnerAgent] = await db.insert(agents).values({ companyId: partnerId, name: `Partner agent ${tag}`, status: "active",
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } } }).returning();
  const token = () => `pcp_${randomUUID().replaceAll("-", "")}`;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const boardKey = token(), agentKey = token();
  await db.insert(boardApiKeys).values({ userId: partnerUser, name: "matrix", keyHash: hash(boardKey) });
  await db.insert(agentApiKeys).values({ companyId: partnerId, agentId: partnerAgent!.id, responsibleUserId: partnerUser, name: "matrix", keyHash: hash(agentKey) });
  const [partnerRun] = await db.insert(heartbeatRuns).values({ companyId: partnerId, agentId: partnerAgent!.id, status: "running",
    invocationSource: "on_demand", responsibleUserId: partnerUser }).returning();
  const runJwt = createLocalAgentJwt(partnerAgent!.id, partnerId, "process", partnerRun!.id, partnerUser);
  if (!runJwt) throw new Error("PAPERCLIP_AGENT_JWT_SECRET must be set for the run JWT credential");
  const origin = { origin: options.origin };
  const credentials: MatrixCredential[] = [
    { name: "session person", headers: { ...origin, cookie: await options.humanSession(partnerUser) } },
    { name: "board key", headers: { ...origin, authorization: `Bearer ${boardKey}` } },
    { name: "agent key", headers: { ...origin, authorization: `Bearer ${agentKey}` } },
    { name: "run JWT", headers: { ...origin, authorization: `Bearer ${runJwt}`, "x-paperclip-run-id": partnerRun!.id } },
  ];
  return { partnerId, partnerUser, partnerAgentId: partnerAgent!.id, credentials };
}

/**
 * A fresh host company with marker content, an active Partners link to `partnerId` and an active share of
 * its project with the partner. Rebuilt for every route file.
 */
export async function seedHost(db: Db, options: { namespace: string; partnerId: string; partnerUser: string }) {
  const tag = randomUUID().slice(0, 8);
  const now = new Date();
  const markers = {
    taskTitle: `mx-task-${tag}`,
    commentBody: `mx-comment-${tag}`,
    agentName: `mx-agent-${tag}`,
    budgetAmount: String(900_000_000 + randomInt(99_999_999)),
    secretName: `mx-secret-${tag}`,
    projectName: `mx-project-${tag}`,
    memberEmail: `mx-member-${tag}@example.test`,
  };
  const [host] = await db.insert(companies).values({ name: `Host ${tag}`, issuePrefix: issuePrefix("H"), issueCounter: 1 }).returning();
  const hostId = host!.id, hostUser = `host-${tag}`;
  await db.insert(authUsers).values({ id: hostUser, name: "Host member", email: markers.memberEmail, emailVerified: true, createdAt: now, updatedAt: now });
  await db.insert(companyMemberships).values({ companyId: hostId, principalType: "user", principalId: hostUser, membershipRole: "owner", status: "active" });
  const [hostAgent] = await db.insert(agents).values({ companyId: hostId, name: markers.agentName, status: "active",
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } } }).returning();
  const [project] = await db.insert(projects).values({ companyId: hostId, name: markers.projectName, status: "in_progress" }).returning();
  const [goal] = await db.insert(goals).values({ companyId: hostId, title: `Goal ${tag}`, level: "company", status: "active" }).returning();
  const [issue] = await db.insert(issues).values({ companyId: hostId, projectId: project!.id, issueNumber: 1,
    identifier: `${host!.issuePrefix}-1`, title: markers.taskTitle, status: "todo", createdByUserId: hostUser }).returning();
  const [comment] = await db.insert(issueComments).values({ companyId: hostId, issueId: issue!.id,
    authorUserId: hostUser, body: markers.commentBody }).returning();
  await db.insert(budgetPolicies).values({ companyId: hostId, scopeType: "company", scopeId: hostId,
    windowKind: "calendar_month_utc", amount: Number(markers.budgetAmount) });
  const [secret] = await db.insert(companySecrets).values({ companyId: hostId, name: markers.secretName, key: `MX_${tag.toUpperCase()}` }).returning();
  const [approval] = await db.insert(approvals).values({ companyId: hostId, type: "runner_review", status: "pending",
    requestedByAgentId: hostAgent!.id, payload: { title: `Approval ${tag}` } }).returning();
  const [hostRun] = await db.insert(heartbeatRuns).values({ companyId: hostId, agentId: hostAgent!.id, status: "succeeded",
    invocationSource: "on_demand", finishedAt: now }).returning();

  const linkId = randomUUID();
  await db.execute(sql`INSERT INTO ${sql.raw(`"${options.namespace}".links`)} (id, company_a_id, company_b_id, accepted_a, accepted_b, status)
    VALUES (${linkId}, ${hostId}, ${options.partnerId}, true, true, 'active')`);
  const [share] = await db.insert(projectPartnerShares).values({ companyId: hostId, projectId: project!.id, partnerCompanyId: options.partnerId,
    partnerLinkId: linkId, role: "collaborator", status: "active", invitedByUserId: hostUser, acceptedByUserId: options.partnerUser, acceptedAt: now }).returning();

  /** Host ids by entity name, for path parameters and request bodies. */
  const hostIds: Record<string, string> = {
    company: hostId, issue: issue!.id, project: project!.id, agent: hostAgent!.id, comment: comment!.id,
    goal: goal!.id, secret: secret!.id, approval: approval!.id, run: hostRun!.id, share: share!.id, user: hostUser,
  };
  return { hostId, hostIds, markers: Object.values(markers) };
}

/** An active host chat endpoint per provider, for the webhook refusal test; returns each `publicId`. */
export async function seedHostChatEndpoints(db: Db, hostId: string, agentId: string, providers: Array<"slack" | "speko" | "agentmail">) {
  const publicIds: Record<string, string> = {};
  for (const provider of providers) {
    const [application] = await db.insert(toolApplications).values({ companyId: hostId, name: provider, type: "chat" }).returning();
    const connectionId = randomUUID();
    await db.insert(toolConnections).values({ id: connectionId, companyId: hostId, applicationId: application!.id, name: provider,
      uid: connectionId, transport: "chat_sdk", connectionPurpose: "channel" });
    publicIds[provider] = randomUUID();
    await db.insert(chatEndpoints).values({ companyId: hostId, connectionId, provider, publicId: publicIds[provider]!,
      assignedAgentId: agentId, status: "active",
      ...(provider === "agentmail" ? { publicationMode: "explicit" as const, externalExecutionPolicy: "agent" as const } : {}) });
  }
  return publicIds;
}

/**
 * Row counts per table of every `public` table with a `company_id` column, for one company, and of every
 * table in `pluginSchemas` (the Partners plugin namespace) with a column that names a company
 * (`company_id`, `*_company_id` other than CRM ids, `company_a_id`, `company_b_id`), keyed `schema.table`.
 * `extraWhere` adds a SQL condition (a fixed string from the test, never input) for named tables.
 */
export async function companyRowCounts(db: Db, companyId: string, extraWhere: Record<string, string> = {},
  pluginSchemas: string[] = []) {
  const tables = await db.execute(sql`SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'company_id' ORDER BY table_name`);
  const names = (tables as unknown as Array<{ table_name: string }>).map((row) => row.table_name);
  const queries = names.map((name) =>
    `SELECT '${name}' AS t, count(*)::int AS n FROM "public"."${name}" WHERE company_id = $1${extraWhere[name] ? ` AND ${extraWhere[name]}` : ""}`);
  if (pluginSchemas.length > 0) {
    const columns = await db.execute(sql`SELECT table_schema, table_name, column_name FROM information_schema.columns
      WHERE table_schema IN (${sql.join(pluginSchemas.map((schema) => sql`${schema}`), sql`, `)})
        AND (column_name LIKE '%company\\_id' OR column_name IN ('company_a_id', 'company_b_id'))
        AND column_name NOT LIKE 'crm\\_%' ORDER BY table_schema, table_name, column_name`);
    const byTable = new Map<string, string[]>();
    for (const row of columns as unknown as Array<{ table_schema: string; table_name: string; column_name: string }>) {
      const key = `"${row.table_schema}"."${row.table_name}"`;
      byTable.set(key, [...(byTable.get(key) ?? []), `"${row.column_name}" = $1::uuid::text`]);
    }
    for (const [table, conditions] of byTable) {
      queries.push(`SELECT '${table.replaceAll("\"", "")}' AS t, count(*)::int AS n FROM ${table} WHERE ${conditions.join(" OR ")}`);
    }
  }
  const counts: Record<string, number> = {};
  for (let start = 0; start < queries.length; start += 50) {
    const union = queries.slice(start, start + 50).join(" UNION ALL ");
    const rows = await db.$client.unsafe(union, [companyId]) as unknown as Array<{ t: string; n: number }>;
    for (const row of rows) counts[row.t] = row.n;
  }
  return counts;
}
