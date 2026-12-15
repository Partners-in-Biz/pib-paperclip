import { createHash, randomInt, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import {
  agentApiKeys, agentCommentary, agentConfigRevisions, agentInstructionRevisions, agents, aiConnectionPools, aiSubscriptions,
  agentWakeupRequests, approvals, assets, authUsers, billingInvoices, boardApiKeys, browserUseBrowsers, browserUseSessions,
  caseDocuments, caseHandoffs, chatGitHubReviews, budgetIncidents, budgetPolicies, cases, chatActions, chatConversations,
  chatDeliveries, chatEndpoints, chatExternalPrincipals, chatPublications, chatSlackManagerGrants, chatVoiceSessions, companies,
  companyMemberships, companySecretProposals, decisions, documentAnnotationThreads, feedbackExports, feedbackVotes,
  mcpOauthClients, mcpOauthGrants, routineDocuments, smokeRuns, companySecretProviderConfigs, companySecrets, companySkillComments,
  companySkillSources, companySkillTestInputs, companySkillTestRuns, companySkillTestRunTemplates, companySkills,
  companySkillVersions, connectionGrantDelegations, connectionGrants, costEvents, decisionTrainingExamples, documentRevisions,
  documents, environmentLeases, executionWorkspaces, folders, goals, heartbeatRuns, invites, issueAccessGrants,
  issueAttachments, issueComments, issueDocuments, issues, issueThreadInteractions, issueTreeHolds, issueWorkProducts,
  issueExternalShares, issuePartnerComments, joinRequests, labels, personalNotes, planningCanvasAgentGrants, planningCanvasComments, planningCanvases,
  planningCanvasInviteLinks, planningCanvasSessionAttendees, planningCanvasSessions, planningCanvasSidekicks, planningCanvasTemplates, plugins,
  projectAccessMembers, projectPartnerShares, projectPartnerTaskRequests, projects, projectWorkspaces, routineRevisions, routines, routineTriggers,
  statusCards, toolActionRequests, toolApplications, toolConnections, toolGatewaySessions, toolInvocations,
  toolMcpGateways, toolMcpGatewayTokens, toolPolicies, toolProfileEntries, toolProfiles, toolRuntimeSlots,
  toolStdioCommandTemplates, userSecretDefinitions, workflows, workspaceOperations, type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";

// Seed rows only need to exist: the matrix never reads these JSON documents, so
// an empty object stands in for the stored shape (no runtime value depends on it).
type AiConnectionPoolRow = typeof aiConnectionPools.$inferInsert;
type RoutineRevisionRow = typeof routineRevisions.$inferInsert;
type DecisionTrainingRow = typeof decisionTrainingExamples.$inferInsert;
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
export async function seedHost(db: Db, options: { namespace: string; partnerId: string; partnerUser: string; origin?: string }) {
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
  const [budgetPolicy] = await db.insert(budgetPolicies).values({ companyId: hostId, scopeType: "company", scopeId: hostId,
    windowKind: "calendar_month_utc", amount: Number(markers.budgetAmount) }).returning();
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
  // Partner-written input (PAR-16432): what the host-agent pass must never see. Kept out of `markers`, which the
  // partner credentials are checked against: a partner may read its own text on its own routes.
  const partnerInputMarkers = { partnerComment: `mx-partner-comment-${tag}`, partnerProposal: `mx-partner-proposal-${tag}` };
  const [partnerComment] = await db.insert(issuePartnerComments).values({ companyId: hostId, issueId: issue!.id, shareId: share!.id,
    authorUserId: options.partnerUser, body: partnerInputMarkers.partnerComment }).returning();
  const [partnerTaskRequest] = await db.insert(projectPartnerTaskRequests).values({ companyId: hostId, shareId: share!.id,
    authorUserId: options.partnerUser, title: partnerInputMarkers.partnerProposal, description: partnerInputMarkers.partnerProposal,
    priority: "medium" }).returning();

  // The host owner's board key, for the control pass: the owner must reach each route the partner was refused.
  const ownerKey = `pcp_${randomUUID().replaceAll("-", "")}`;
  await db.insert(boardApiKeys).values({ userId: hostUser, name: "matrix owner", keyHash: createHash("sha256").update(ownerKey).digest("hex") });
  const owner: MatrixCredential = { name: "host owner", headers: { ...(options.origin ? { origin: options.origin } : {}), authorization: `Bearer ${ownerKey}` } };

  /** Host ids by entity name, for path parameters and request bodies. */
  const hostIds: Record<string, string> = {
    company: hostId, issue: issue!.id, project: project!.id, agent: hostAgent!.id, comment: comment!.id,
    goal: goal!.id, secret: secret!.id, approval: approval!.id, run: hostRun!.id, share: share!.id, user: hostUser,
    partnerComment: partnerComment!.id, partnerTaskRequest: partnerTaskRequest!.id,
    ...await seedHostRows(db, { hostId, hostUser, agentId: hostAgent!.id, issueId: issue!.id, projectId: project!.id, runId: hostRun!.id,
      approvalId: approval!.id, budgetPolicyId: budgetPolicy!.id, tag }),
  };
  return { hostId, hostIds, owner, markers: Object.values(markers), partnerInputMarkers: Object.values(partnerInputMarkers),
    hostAgentId: hostAgent!.id, hostUser, hostMarkers: markers };
}

/**
 * The host agent's own credentials (agent key, run JWT of a running run) for the host-agent pass of the
 * matrix (PAR-16432, plan 5.9 and section 6): the seeded task is assigned to the agent and marked shared,
 * with its shared copy, so the agent reaches everything about it a host agent can.
 */
export async function seedHostAgentCredentials(db: Db, seed: Awaited<ReturnType<typeof seedHost>>, origin: string) {
  const issueId = seed.hostIds.issue!;
  const [issue] = await db.update(issues).set({ assigneeAgentId: seed.hostAgentId, externalVisibility: "shared" })
    .where(eq(issues.id, issueId)).returning();
  await db.insert(issueExternalShares).values({ issueId, companyId: seed.hostId, projectId: issue!.projectId!, sharedTitle: issue!.title,
    sharedDescription: issue!.description, sharedByUserId: seed.hostUser });
  const agentKey = `pcp_${randomUUID().replaceAll("-", "")}`;
  await db.insert(agentApiKeys).values({ companyId: seed.hostId, agentId: seed.hostAgentId, responsibleUserId: seed.hostUser, name: "matrix host agent",
    keyHash: createHash("sha256").update(agentKey).digest("hex") });
  const [run] = await db.insert(heartbeatRuns).values({ companyId: seed.hostId, agentId: seed.hostAgentId, status: "running",
    invocationSource: "on_demand", responsibleUserId: seed.hostUser }).returning();
  const runJwt = createLocalAgentJwt(seed.hostAgentId, seed.hostId, "process", run!.id, seed.hostUser);
  if (!runJwt) throw new Error("PAPERCLIP_AGENT_JWT_SECRET must be set for the run JWT credential");
  const credentials: MatrixCredential[] = [
    { name: "host agent key", headers: { origin, authorization: ["Bearer", agentKey].join(" ") } },
    { name: "host run JWT", headers: { origin, authorization: ["Bearer", runJwt].join(" "), "x-paperclip-run-id": run!.id } },
  ];
  return credentials;
}

/** An active chat endpoint of `provider` on its own chat connection. */
async function insertChatEndpoint(db: Db, hostId: string, agentId: string, provider: "slack" | "speko" | "agentmail") {
  const [application] = await db.insert(toolApplications).values({ companyId: hostId, name: `${provider}-${randomUUID()}`, type: "chat" })
    .returning();
  const connectionId = randomUUID();
  await db.insert(toolConnections).values({ id: connectionId, companyId: hostId, applicationId: application!.id, name: provider,
    uid: connectionId, transport: "chat_sdk", connectionPurpose: "channel" });
  const [endpoint] = await db.insert(chatEndpoints).values({ companyId: hostId, connectionId, provider, publicId: randomUUID(),
    assignedAgentId: agentId, status: "active",
    ...(provider === "agentmail" ? { publicationMode: "explicit" as const, externalExecutionPolicy: "agent" as const } : {}) }).returning();
  return { id: endpoint!.id, publicId: endpoint!.publicId, connectionId };
}

/** An active host chat endpoint per provider, for the webhook refusal test; returns each `publicId`. */
export async function seedHostChatEndpoints(db: Db, hostId: string, agentId: string, providers: Array<"slack" | "speko" | "agentmail">) {
  const publicIds: Record<string, string> = {};
  for (const provider of providers) publicIds[provider] = (await insertChatEndpoint(db, hostId, agentId, provider)).publicId;
  return publicIds;
}

/**
 * One host row of every other company-owned kind a route takes by id (PAR-17003), keyed by entity name for
 * `fillPath` and the body generator. Rows are minimal: each only has to be found by its route.
 */
async function seedHostRows(db: Db, host: { hostId: string; hostUser: string; agentId: string; issueId: string; projectId: string;
  runId: string; approvalId: string; budgetPolicyId: string; tag: string }) {
  const { hostId: companyId, hostUser, agentId, issueId, projectId, runId, tag } = host;
  const now = new Date(), later = new Date(Date.now() + 86_400_000);
  const one = async <T>(rows: Promise<T[]>) => (await rows)[0]!;
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");

  // Tool access: an application, a tool connection with an organization grant, profiles, policies, gateways.
  const application = await one(db.insert(toolApplications).values({ companyId, name: `mx-app-${tag}`, type: "mcp_http" }).returning());
  const connectionId = randomUUID();
  await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId: application.id, name: `mx-conn-${tag}`,
    uid: connectionId, transport: "mcp_remote", status: "active" });
  const grant = await one(db.insert(connectionGrants).values({ companyId, connectionId, kind: "agent", subjectAgentId: agentId }).returning());
  const delegation = await one(db.insert(connectionGrantDelegations).values({ companyId, grantId: grant.id, agentId,
    createdByUserId: hostUser }).returning());
  const aiConnectionId = randomUUID();
  await db.insert(toolConnections).values({ id: aiConnectionId, companyId, applicationId: application.id, name: `mx-ai-${tag}`,
    uid: aiConnectionId, transport: "runtime_auth", connectionPurpose: "ai", status: "active" });
  const profile = await one(db.insert(toolProfiles).values({ companyId, profileKey: `mx-profile-${tag}`, name: `mx-profile-${tag}` }).returning());
  const entry = await one(db.insert(toolProfileEntries).values({ companyId, profileId: profile.id, selectorType: "application",
    applicationId: application.id }).returning());
  const gateway = await one(db.insert(toolMcpGateways).values({ companyId, name: `mx-gw-${tag}`, slug: `mx-gw-${tag}`,
    profileId: profile.id }).returning());
  const gatewayToken = await one(db.insert(toolMcpGatewayTokens).values({ companyId, gatewayId: gateway.id, name: "mx",
    tokenHash: sha(`gw-${tag}`) }).returning());
  const policy = await one(db.insert(toolPolicies).values({ companyId, name: `mx-policy-${tag}`, policyType: "allow" }).returning());
  const runtimeSlot = await one(db.insert(toolRuntimeSlots).values({ companyId, slotKey: `mx-slot-${tag}` }).returning());
  const stdioTemplate = await one(db.insert(toolStdioCommandTemplates).values({ companyId, templateKey: `mx-tpl-${tag}`,
    name: "mx", command: "true" }).returning());
  const invocation = await one(db.insert(toolInvocations).values({ companyId, toolName: "mx_tool", connectionId }).returning());
  const actionRequest = await one(db.insert(toolActionRequests).values({ companyId, invocationId: invocation.id,
    canonicalArgumentsHash: sha("{}"), canonicalArgumentsSummary: { summary: "mx" } }).returning());
  const gatewaySession = await one(db.insert(toolGatewaySessions).values({ companyId, agentId, runId, tokenHash: sha(`gws-${tag}`),
    expiresAt: later }).returning());
  // A pool is itself an AI connection (its id references `tool_connections`).
  const poolId = randomUUID();
  await db.insert(toolConnections).values({ id: poolId, companyId, applicationId: application.id, name: `mx-pool-${tag}`,
    uid: poolId, transport: "runtime_auth", connectionPurpose: "ai", status: "active" });
  const pool = await one(db.insert(aiConnectionPools).values({ id: poolId, companyId, pluginKey: "mx", config: {} as AiConnectionPoolRow["config"] }).returning());
  const subscription = await one(db.insert(aiSubscriptions).values({ companyId, provider: "anthropic", accountKey: `mx-${tag}`,
    name: "mx" }).returning());

  // Chat, email and voice: an endpoint per provider, with a conversation, delivery, publication, action and principal.
  const endpoint = await insertChatEndpoint(db, companyId, agentId, "slack");
  const emailEndpoint = await insertChatEndpoint(db, companyId, agentId, "agentmail");
  const voiceEndpoint = await insertChatEndpoint(db, companyId, agentId, "speko");
  const conversation = await one(db.insert(chatConversations).values({ companyId, endpointId: endpoint.id, issueId,
    externalConversationId: `mx-${tag}`, externalLabel: "mx" }).returning());
  const delivery = await one(db.insert(chatDeliveries).values({ companyId, endpointId: endpoint.id, conversationId: conversation.id,
    providerEventId: `mx-${tag}`, deduplicationKey: `mx-${tag}`, eventKind: "message", normalizedEvent: {} }).returning());
  const publication = await one(db.insert(chatPublications).values({ companyId, endpointId: endpoint.id, conversationId: conversation.id,
    issueId, idempotencyKey: `mx-${tag}`, payload: { text: "mx" } }).returning());
  const emailConversation = await one(db.insert(chatConversations).values({ companyId, endpointId: emailEndpoint.id, issueId,
    externalConversationId: `mx-mail-${tag}`, externalLabel: "mx" }).returning());
  const emailPublication = await one(db.insert(chatPublications).values({ companyId, endpointId: emailEndpoint.id,
    conversationId: emailConversation.id, issueId, idempotencyKey: `mx-mail-${tag}`, payload: { text: "mx" } }).returning());
  const action = await one(db.insert(chatActions).values({ companyId, endpointId: endpoint.id, kind: "slash_command",
    providerActionId: `mx-${tag}` }).returning());
  const principal = await one(db.insert(chatExternalPrincipals).values({ companyId, provider: "slack", providerAccountId: `mx-${tag}`,
    externalId: `mx-${tag}` }).returning());
  const slackManagerGrant = await one(db.insert(chatSlackManagerGrants).values({ companyId, userId: hostUser, slackUserId: "UMX",
    workspaceId: "TMX", workspaceName: "mx", managerAppId: "AMX" }).returning());
  const voiceConversation = await one(db.insert(chatConversations).values({ companyId, endpointId: voiceEndpoint.id, issueId,
    externalConversationId: `mx-voice-${tag}`, externalLabel: "mx" }).returning());
  const voiceSession = await one(db.insert(chatVoiceSessions).values({ companyId, endpointId: voiceEndpoint.id,
    conversationId: voiceConversation.id, issueId, assignedAgentId: agentId, callerId: hostUser, callerAuthority: "member",
    mode: "browser", generation: 1, credentialFingerprint: sha(`v-${tag}`), toolTokenHash: sha(`vt-${tag}`),
    idempotencyKey: `mx-${tag}`, requestFingerprint: sha(`vr-${tag}`), expiresAt: later }).returning());

  // Issue-side rows.
  const asset = await one(db.insert(assets).values({ companyId, provider: "local_disk", objectKey: `mx/${tag}.txt`,
    contentType: "text/plain", byteSize: 2, sha256: sha("mx") }).returning());
  const attachment = await one(db.insert(issueAttachments).values({ companyId, issueId, assetId: asset.id }).returning());
  const document = await one(db.insert(documents).values({ companyId, latestBody: "mx", title: "mx" }).returning());
  await db.insert(issueDocuments).values({ companyId, issueId, documentId: document.id, key: "plan" });
  const documentRevision = await one(db.insert(documentRevisions).values({ companyId, documentId: document.id, revisionNumber: 1,
    body: "mx" }).returning());
  const interaction = await one(db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation",
    payload: { version: 1, prompt: "mx" } }).returning());
  const connectionIntent = await one(db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "connection_intent",
    payload: { version: 1, serviceSlug: "mx", serviceName: "mx", requestingAgentId: agentId, requestingAgentName: "mx",
      phase: "requested" } }).returning());
  const hold = await one(db.insert(issueTreeHolds).values({ companyId, rootIssueId: issueId, mode: "pause" }).returning());
  const workProduct = await one(db.insert(issueWorkProducts).values({ companyId, issueId, type: "artifact", provider: "paperclip",
    title: "mx", status: "active" }).returning());
  const accessGrant = await one(db.insert(issueAccessGrants).values({ issueId, subjectType: "agent", subjectId: agentId,
    source: "explicit" }).returning());
  const label = await one(db.insert(labels).values({ companyId, name: `mx-${tag}`, color: "#000000" }).returning());
  const hostCase = await one(db.insert(cases).values({ companyId, caseNumber: 1, identifier: `MXC-${tag}`, caseType: "general",
    title: "mx" }).returning());

  // Agents, routines, workflows, workspaces and the rest.
  const agentRevision = await one(db.insert(agentConfigRevisions).values({ companyId, agentId, beforeConfig: {}, afterConfig: {} }).returning());
  const instructionsRevision = await one(db.insert(agentInstructionRevisions).values({ companyId, agentId, entryFile: "AGENTS.md",
    contentBase64: Buffer.from("mx").toString("base64"), contentHash: sha("mx"), byteLength: 2, source: "manual" }).returning());
  const agentKey = await one(db.insert(agentApiKeys).values({ companyId, agentId, name: "mx", keyHash: sha(`ak-${tag}`) }).returning());
  const boardKey = await one(db.insert(boardApiKeys).values({ userId: hostUser, name: "mx spare", keyHash: sha(`bk-${tag}`) }).returning());
  const commentary = await one(db.insert(agentCommentary).values({ companyId, agentId, runId, kind: "suggestion", body: "mx",
    idempotencyKey: `mx-${tag}`, payloadHash: sha("mx") }).returning());
  const routine = await one(db.insert(routines).values({ companyId, title: `mx-routine-${tag}`, projectId, assigneeAgentId: agentId }).returning());
  const routineTrigger = await one(db.insert(routineTriggers).values({ companyId, routineId: routine.id, kind: "webhook",
    publicId: `mx${tag}` }).returning());
  const routineRevision = await one(db.insert(routineRevisions).values({ companyId, routineId: routine.id, revisionNumber: 1,
    title: "mx", snapshot: {} as RoutineRevisionRow["snapshot"] }).returning());
  const workflow = await one(db.insert(workflows).values({ companyId, name: `mx-${tag}`, prompt: "mx" }).returning());
  const statusCard = await one(db.insert(statusCards).values({ companyId, interestPrompt: "mx", refreshPolicy: { mode: "manual", triggers: { statusTransitions: false, membershipChanges: false, humanComments: false, assigneeChanges: false, anyUpdate: false } } }).returning());
  const executionWorkspace = await one(db.insert(executionWorkspaces).values({ companyId, projectId, mode: "shared_workspace",
    strategyType: "project_primary", name: "mx" }).returning());
  const workspace = await one(db.insert(projectWorkspaces).values({ companyId, projectId, name: "mx" }).returning());
  const operation = await one(db.insert(workspaceOperations).values({ companyId, phase: "setup", heartbeatRunId: runId }).returning());
  const lease = await one(db.insert(environmentLeases).values({ companyId }).returning());
  const projectMember = await one(db.insert(projectAccessMembers).values({ companyId, projectId, subjectType: "agent",
    subjectId: agentId }).returning());
  const board = await one(db.insert(planningCanvases).values({ companyId, title: `mx-board-${tag}`, scope: "company" }).returning());
  const boardComment = await one(db.insert(planningCanvasComments).values({ companyId, boardId: board.id, body: "mx" }).returning());
  const boardGrant = await one(db.insert(planningCanvasAgentGrants).values({ companyId, boardId: board.id, agentId, issueId,
    grantedByUserId: hostUser, source: "mention" }).returning());
  // Live sessions (PAR-19799): one guest invite link, session and attendee on the board.
  const boardInviteLink = await one(db.insert(planningCanvasInviteLinks).values({ companyId, boardId: board.id,
    tokenHash: sha(`link-${tag}`), createdByUserId: hostUser }).returning());
  const boardSession = await one(db.insert(planningCanvasSessions).values({ companyId, boardId: board.id,
    startedByUserId: hostUser }).returning());
  const boardAttendee = await one(db.insert(planningCanvasSessionAttendees).values({ companyId, sessionId: boardSession.id,
    boardId: board.id, kind: "member", userId: hostUser }).returning());
  // Templates (PAR-19772): one company template, so the template routes reach a host row for the owner.
  const template = await one(db.insert(planningCanvasTemplates).values({ companyId, scope: "company", ownerUserId: hostUser,
    name: `mx-template-${tag}`, sourceScope: "company" }).returning());
  // Sidekicks (PAR-19775): one live preset, so the preset routes reach a host row for the owner.
  const sidekick = await one(db.insert(planningCanvasSidekicks).values({ companyId, name: `mx-sidekick-${tag}`, icon: "sparkles",
    instruction: "mx", createdBy: hostUser }).returning());
  const folder = await one(db.insert(folders).values({ companyId, kind: "skill", name: "mx", slug: `mx-${tag}` }).returning());
  const note = await one(db.insert(personalNotes).values({ companyId, userId: hostUser, title: "mx" }).returning());
  const event = await one(db.insert(costEvents).values({ companyId, provider: "anthropic", model: "mx", costCents: 1,
    occurredAt: now, agentId }).returning());
  const incident = await one(db.insert(budgetIncidents).values({ companyId, policyId: host.budgetPolicyId, scopeType: "company",
    scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", windowStart: now, windowEnd: later,
    thresholdType: "hard", amountLimit: 1, amountObserved: 2 }).returning());
  const definition = await one(db.insert(userSecretDefinitions).values({ companyId, key: `MX_${tag.toUpperCase()}`, name: "mx" }).returning());
  const secretProposal = await one(db.insert(companySecretProposals).values({ companyId, kind: "secret", proposedName: "mx",
    proposedKey: `MX_P_${tag.toUpperCase()}`, justification: "mx",
    proposedByAgentId: agentId, originRunId: runId, expiresAt: later }).returning());
  const secretProviderConfig = await one(db.insert(companySecretProviderConfigs).values({ companyId, provider: "local_encrypted",
    displayName: "mx" }).returning());
  const decisionTraining = await one(db.insert(decisionTrainingExamples).values({ companyId, sourceKind: "approval",
    sourceId: host.approvalId, issueId, cutoffAt: now, snapshot: {} as DecisionTrainingRow["snapshot"], createdByUserId: hostUser }).returning());
  const invite = await one(db.insert(invites).values({ companyId, tokenHash: sha(`inv-${tag}`), expiresAt: later }).returning());
  const joinRequest = await one(db.insert(joinRequests).values({ inviteId: invite.id, companyId, requestType: "agent",
    agentName: "mx", requestIp: "127.0.0.1" }).returning());

  // Skills: a skill with a version, comment, test input and test run; a source and a test-run template.
  const skill = await one(db.insert(companySkills).values({ companyId, key: `mx-${tag}`, slug: `mx-${tag}`, name: "mx",
    markdown: "# mx", sourceType: "managed" }).returning());
  const skillVersion = await one(db.insert(companySkillVersions).values({ companyId, companySkillId: skill.id, revisionNumber: 1 }).returning());
  const skillComment = await one(db.insert(companySkillComments).values({ companyId, companySkillId: skill.id, body: "mx" }).returning());
  const skillInput = await one(db.insert(companySkillTestInputs).values({ companyId, skillId: skill.id, name: "mx", content: "mx" }).returning());
  const skillTestRun = await one(db.insert(companySkillTestRuns).values({ companyId, skillId: skill.id, inputSnapshot: "{}",
    skillVersionId: skillVersion.id, agentId, issueId }).returning());
  const skillSource = await one(db.insert(companySkillSources).values({ companyId, repositoryUrl: "https://github.com/mx/mx",
    fullName: "mx/mx", trackingRef: "main" }).returning());
  const skillTemplate = await one(db.insert(companySkillTestRunTemplates).values({ companyId, name: "mx", body: "mx" }).returning());

  // Decisions, members, annotation threads, feedback traces, browsers, invoices, handoffs, reviews, MCP grants.
  const decision = await one(db.insert(decisions).values({ companyId, originAgentId: agentId, originIssueId: issueId, originRunId: runId,
    title: "mx", body: "mx", options: [{ id: "a", label: "A" }], expiresAt: later, signedSpec: "mx", targetSnapshots: {} } as never).returning());
  const memberUser = `matrix-member-${tag}`;
  await db.insert(authUsers).values({ id: memberUser, name: "Matrix member", email: `${memberUser}@example.test`, emailVerified: true,
    createdAt: now, updatedAt: now });
  const member = await one(db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: memberUser,
    status: "active", membershipRole: "member" }).returning());
  const thread = async (owner: { issueId: string } | { caseId: string } | { routineId: string }, documentId: string, documentKey: string) =>
    (await one(db.insert(documentAnnotationThreads).values({ companyId, ...owner, documentId, documentKey, originalRevisionNumber: 1, currentRevisionNumber: 1, selectedText: "mx", normalizedStart: 0,
    normalizedEnd: 2, markdownStart: 0, markdownEnd: 2, anchorSelector: {} } as never).returning()) as { id: string }).id;
  const caseDocument = await one(db.insert(documents).values({ companyId, latestBody: "mx", title: "mx" }).returning());
  await db.insert(caseDocuments).values({ companyId, caseId: hostCase.id, documentId: caseDocument.id, key: "plan" });
  const routineDocument = await one(db.insert(documents).values({ companyId, latestBody: "mx", title: "mx" }).returning());
  await db.insert(routineDocuments).values({ companyId, routineId: routine.id, documentId: routineDocument.id, key: "description" });
  const vote = await one(db.insert(feedbackVotes).values({ companyId, issueId, targetType: "issue_comment", targetId: issueId,
    authorUserId: hostUser, vote: "up" }).returning());
  const trace = await one(db.insert(feedbackExports).values({ companyId, feedbackVoteId: vote.id, issueId, authorUserId: hostUser,
    targetType: "issue_comment", targetId: issueId, vote: "up", targetSummary: {} } as never).returning());
  const browserSession = await one(db.insert(browserUseSessions).values({ companyId, issueId, agentId, connectionId,
    grantId: grant.id } as never).returning());
  const browser = await one(db.insert(browserUseBrowsers).values({ companyId, sessionId: (browserSession as { id: string }).id,
    providerBrowserId: randomUUID() } as never).returning());
  const invoice = await one(db.insert(billingInvoices).values({ companyId, biller: "anthropic", externalId: `mx-${tag}`, currency: "USD",
    receiptHash: sha(`inv-${tag}`), importedBy: hostUser } as never).returning());
  const wakeup = await one(db.insert(agentWakeupRequests).values({ companyId, agentId, source: "assignment" }).returning());
  const handoff = await one(db.insert(caseHandoffs).values({ companyId, caseId: hostCase.id, issueId, version: 1, phase: "open",
    instructions: "mx", actorType: "user", actorId: hostUser, wakeupRequestId: wakeup.id, idempotencyKey: `mx-${tag}`,
    inputFingerprint: sha("mx"), destinationKind: "agent", toAgentId: agentId, state: "pending_dispatch" } as never).returning());
  const review = await one(db.insert(chatGitHubReviews).values({ companyId, endpointId: endpoint.id, issueId, repositoryId: "1",
    repository: "mx/mx", pullNumber: 1, headSha: "0".repeat(40), deliveryId: `mx-${tag}`, configurationRevision: 1,
    policySnapshot: {}, event: {} } as never).returning());
  const mcpClient = await one(db.insert(mcpOauthClients).values({ id: `mx-${tag}`, name: "mx", redirectUris: ["http://127.0.0.1/cb"] }).returning());
  const mcpGrant = await one(db.insert(mcpOauthGrants).values({ companyId, userId: hostUser, clientId: mcpClient.id,
    resource: "http://127.0.0.1/mcp", scopes: ["mcp"] } as never).returning());

  const smokeRun = await one(db.insert(smokeRuns).values({ companyId, trigger: "manual" } as never).returning()) as { id: string };

  return {
    smokeRun: smokeRun.id, decision: decision.id, member: member.id, thread: await thread({ issueId }, document.id, "plan"),
    caseThread: await thread({ caseId: hostCase.id }, caseDocument.id, "plan"),
    routineThread: await thread({ routineId: routine.id }, routineDocument.id, "description"),
    trace: (trace as { id: string }).id, browser: (browser as { id: string }).id, invoice: (invoice as { id: string }).id,
    handoff: (handoff as { id: string }).id, review: (review as { id: string }).id, mcpConnection: (mcpGrant as { id: string }).id,
    application: application.id, connection: connectionId, grant: grant.id, delegation: delegation.id, aiConnection: aiConnectionId,
    profile: profile.id, entry: entry.id, gateway: gateway.id, gatewayPublic: gateway.gatewayPublicId, gatewayToken: gatewayToken.id,
    policy: policy.id, runtimeSlot: runtimeSlot.id, stdioTemplate: stdioTemplate.id, actionRequest: actionRequest.id,
    gatewaySession: gatewaySession.id, pool: pool.id, subscription: subscription.id,
    endpoint: endpoint.id, emailEndpoint: emailEndpoint.id, emailConnection: emailEndpoint.connectionId, voiceEndpoint: voiceEndpoint.id,
    conversation: conversation.id, delivery: delivery.id, publication: publication.id, emailPublication: emailPublication.id,
    action: action.id, principal: principal.id, slackManagerGrant: slackManagerGrant.id, voiceSession: voiceSession.id,
    asset: asset.id, attachment: attachment.id, document: document.id, documentKey: "plan", documentRevision: documentRevision.id,
    interaction: interaction.id, connectionIntent: connectionIntent.id, hold: hold.id, workProduct: workProduct.id,
    accessGrant: accessGrant.id, label: label.id, case: hostCase.id,
    agentRevision: agentRevision.id, instructionsRevision: instructionsRevision.id, agentKey: agentKey.id, boardKey: boardKey.id,
    agentCommentary: commentary.id, routine: routine.id, routineTrigger: routineTrigger.id, routineTriggerPublic: routineTrigger.publicId!,
    routineRevision: routineRevision.id, workflow: workflow.id, statusCard: statusCard.id, executionWorkspace: executionWorkspace.id,
    workspace: workspace.id, operation: operation.id, lease: lease.id, projectMember: projectMember.id, board: board.id,
    boardComment: boardComment.id, boardGrant: boardGrant.id,
    boardInviteLink: boardInviteLink.id, boardSession: boardSession.id, boardAttendee: boardAttendee.id, template: template.id, sidekick: sidekick.id, folder: folder.id, note: note.id, event: event.id, incident: incident.id,
    definition: definition.id, secretProposal: secretProposal.id, secretProviderConfig: secretProviderConfig.id,
    decisionTraining: decisionTraining.id, invite: invite.id, joinRequest: joinRequest.id,
    skill: skill.id, skillVersion: skillVersion.id, skillComment: skillComment.id, skillInput: skillInput.id,
    skillTestRun: skillTestRun.id, skillSource: skillSource.id, skillTemplate: skillTemplate.id,
  };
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
