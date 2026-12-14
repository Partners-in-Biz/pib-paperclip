import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { instanceUserRoles } from "@paperclipai/db";
import {
  companyPortabilityImportSchema, companyPortabilityPreviewSchema, connectionRequestInputSchema, connectionsSearchInputSchema,
  emailSendSchema, evaluateSkillPolicySchema, replaceSkillPolicySchema, sendChatMessageSchema, slackManagedProvisionSchema,
  startClaudeSetupTokenSessionRequestSchema,
} from "@paperclipai/shared";
import { companyImportTransferDeclarationSchema } from "@paperclipai/shared/company-import-transfer";
import {
  companyRowCounts, installPartnersPlugin, seedHost, seedHostAgentCredentials, seedHostChatEndpoints, seedPartner,
} from "./helpers/partner-share-matrix-seed.js";
import { recoveryPostgresSupport } from "./helpers/recovery-postgres.js";
import { loadActualRoutes } from "./helpers/route-inventory.js";
import { bodyFromSchema, generateBody, learnedRouteSchemas, MATRIX_OPERATION_HEADER } from "./helpers/route-request-bodies.js";
import { startRunnerApiTestServer } from "./helpers/runner-api-server.js";
import { instanceSettingsService } from "../services/instance-settings.js";

// Wraps `validate(...)` so the matrix learns each route's zod schema from the request that reaches it.
vi.mock("../middleware/validate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../middleware/validate.js")>();
  const { recordRouteSchema } = await import("./helpers/route-request-bodies.js");
  const wrap = (factory: typeof actual.validate) => (schema: Parameters<typeof actual.validate>[0]) => {
    const middleware = factory(schema);
    return (...args: Parameters<typeof middleware>) => {
      recordRouteSchema(args[0].headers, schema);
      return middleware(...args);
    };
  };
  return { ...actual, validate: wrap(actual.validate), validateIssueMutationBody: wrap(actual.validateIssueMutationBody) };
});

/**
 * Cross-tenant matrix, part 1 (PAR-16430; plan PAR-16416 section 6, N6). Every route of the inventory is
 * called with host ids by four partner credentials through the real `createApp` and `actorMiddleware`.
 * (1) A route whose path or body takes a host id answers 401, 403 or 404, unless it is on ALLOWED (with a
 * reason). (2) No response contains a host marker. The seed is rebuilt per route file and the host
 * company's row counts (core tables and the Partners plugin tables) must not change.
 * Part 2 (PAR-16449, N10): a mutating route gets a body that passes validation, so a 400 or 422 fails the
 * case. The body is built from the zod schema the route's `validate(...)` names (learned on the first call),
 * else from BODY_FIXTURES.
 */

const DISCOVERY_REPORT = process.env.PARTNER_MATRIX_REPORT;
const REQUEST_TIMEOUT_MS = 15_000;
const FILE_TIMEOUT_MS = 240_000;
const CONCURRENCY = 8;
const REFUSED = new Set([401, 403, 404]);

/** Routes a blind caller cannot exercise (plan section 6). Each has a hand-written refusal test or none to give. */
const SKIP: Array<{ match: RegExp; reason: string }> = [
  { match: /^POST \/api\/companies$/, reason: "creates a company outside the company gate" },
  { match: /^\w+ \/api\/auth(\/|$)/, reason: "sign-in and session routes; would end the partner session" },
  { match: /^POST \/api\/cli-auth\/revoke-current$/, reason: "revokes the caller's own board key; takes no id" },
  { match: /^POST \/api\/bootstrap\/claim$/, reason: "makes the caller first instance admin on an instance without one; takes no id" },
  { match: /^\w+ \/api\/instance\//, reason: "instance routes outside the company gate" },
  { match: /^POST \/api\/(chat|voice)-webhooks\//, reason: "webhooks authenticated by provider signature" },
  { match: /^\w+ \/api\/canvas-guest\//,
    reason: "outside canvas guests, mounted before actorMiddleware: only an invite token or guest Bearer is read; take no company id" },
  { match: /^POST \/api\/routine-triggers\/public\//, reason: "routine webhook authenticated by its trigger secret or signature" },
  { match: /^POST \/api\/plugins\/\{pluginId\}\/webhooks\//, reason: "instance plugin webhook, verified by the plugin; takes no company id" },
  { match: /^POST \/mcp(\/runner)?\/oauth\//, reason: "OAuth protocol endpoints, authenticated by client and token; take no company id" },
];

/**
 * Skip-listed routes that take a company or task id (or an id that resolves to one company), with the
 * hand-written refusal test that covers each instead of the matrix (plan section 6).
 */
const SKIP_REFUSAL_TESTS: Record<string, string> = {
  "POST /api/chat-webhooks/{publicId}/{provider}": "webhooks for a host endpoint refuse partner callers",
  "POST /api/chat-webhooks/agentmail/{publicId}": "webhooks for a host endpoint refuse partner callers",
  "POST /api/voice-webhooks/{publicId}/events": "webhooks for a host endpoint refuse partner callers",
  "POST /api/voice-webhooks/{publicId}/tools": "webhooks for a host endpoint refuse partner callers",
  "POST /api/routine-triggers/public/{publicId}/fire": "webhooks for a host endpoint refuse partner callers",
};

/** Routes that take a host id and may answer something other than 401/403/404, with the reason. */
const ALLOWED: Record<string, string> = {
  "GET /api/companies/{companyId}/environments": "instance environments; `companyId` is not read (assertCanReadInstanceEnvironments)",
  "GET /api/companies/{companyId}/environments/capabilities": "instance adapter capabilities; `companyId` is not read",
  "GET /api/heartbeat-runs/{runId}/issues": "answers `200 []` for a foreign or missing run alike, by design (activity.ts)",
  ...Object.fromEntries(["GET authorize", "POST authorize", "POST token", "GET userinfo", "POST revoke"].map((route) => {
    const [method, name] = route.split(" ");
    return [`${method} /api/companies/{companyId}/smoke-lab/oauth/${name}`,
      "the smoke lab's stand-in OAuth provider: public by design behind the instance smoke-lab switch; holds no company data"];
  })),
  "POST /api/join-requests/{requestId}/claim-api-key": "claim route for an agent without a key: answers the request state (409) before the claim-secret check, and returns no host data",
  "GET /api/tool-gateway/gateways/{gatewayId}/mcp": "MCP Streamable HTTP endpoint: GET answers 405 before auth and carries no data",
  "GET /mcp/gateways/{gatewayPublicId}": "MCP Streamable HTTP endpoint: GET answers 405 before auth and carries no data",
  "POST /api/mcp/plugin-tools": "MCP Streamable HTTP endpoint: a partner run JWT is scoped to its own company/run and an empty body answers JSON-RPC method-not-found (HTTP 200) carrying no host data",
  "POST /api/board-api-keys": "creates the caller's own board key; reads no id from the body",
  "POST /api/cli-auth/challenges": "anyone may open a CLI login challenge; `requestedCompanyId` is a hint resolved against the approving person's own memberships (board-auth.ts)",
  "POST /api/invites/{inviteId}/revoke": "per-client rate limit answers 429 before the lookup; takes an invite id, not a host id",
  "POST /api/invites/{token}/accept": "per-client rate limit answers 429 before the lookup; takes an invite token, not a host id",
};

/**
 * Cross-tenant leaks this matrix found and that are not fixed yet, with the issue that fixes each. The route is
 * exempt from the refusal check until the fix lands; remove the row with the fix.
 */
const KNOWN_LEAKS: Record<string, string> = {
};

/**
 * Bodies for mutating routes that parse their body in the handler, not through `validate(...)`, so the
 * matrix cannot learn the schema. Each returns a body the route accepts, with host ids.
 */
type Ids = Record<string, string>;
const existingHost = (ids: Ids) => ({ target: { mode: "existing_company", companyId: ids.company } });
const BODY_FIXTURES: Record<string, (ids: Ids) => unknown> = {
  "POST /api/agents/me/chat/messages": (ids) => bodyFromSchema(sendChatMessageSchema, ids),
  "POST /api/agents/me/secret-proposals": (ids) => ({ kind: "binding", secretId: ids.secret, targetAgentId: ids.agent,
    configPath: "env.MX_VALUE", justification: "matrix" }),
  "POST /api/board-claim/{token}/claim": () => ({ code: "matrix" }),
  "POST /api/companies/import": (ids) => bodyFromSchema(companyPortabilityImportSchema, ids, existingHost(ids)),
  "POST /api/companies/import/preview": (ids) => bodyFromSchema(companyPortabilityPreviewSchema, ids, existingHost(ids)),
  "POST /api/companies/import/transfers": (ids) => bodyFromSchema(companyImportTransferDeclarationSchema, ids,
    { totalBytes: 1, partSizeBytes: 1, zipSha256: "0".repeat(64), parts: [{ index: 0, byteSize: 1, sha256: "0".repeat(64) }] }),
  // The connection-management guard reads the body before `validate(...)`.
  "POST /api/chat-endpoints/{endpointId}/slack/managed/provision": (ids) => bodyFromSchema(slackManagedProvisionSchema, ids),
  "POST /api/companies/{companyId}/email/send": (ids) => bodyFromSchema(emailSendSchema, ids,
    { endpointId: randomUUID(), parentIssueId: ids.issue, to: ["mx@example.test"], subject: "matrix", text: "matrix",
      idempotencyKey: randomUUID() }),
  "POST /api/companies/{companyId}/setup-token-login-sessions": (ids) => bodyFromSchema(startClaudeSetupTokenSessionRequestSchema, ids),
  "POST /api/companies/{companyId}/skill-policy/evaluate": (ids) => bodyFromSchema(evaluateSkillPolicySchema, ids),
  "PUT /api/companies/{companyId}/skill-policy": (ids) => bodyFromSchema(replaceSkillPolicySchema, ids),
  "POST /api/plugins/tools/execute": (ids) => ({ tool: "mx:tool", parameters: {},
    runContext: { agentId: ids.agent, runId: ids.run, companyId: ids.company, projectId: ids.project } }),
  "POST /runtime-tools/connections/request": (ids) => bodyFromSchema(connectionRequestInputSchema, ids),
  "POST /runtime-tools/connections/search": (ids) => bodyFromSchema(connectionsSearchInputSchema, ids),
  // A middleware checks `mode` before `validate(...)` runs.
  "POST /api/agents/{id}/skills/sync": () => ({ mode: "add", desiredSkills: [] }),
  "POST /api/companies/{companyId}/inbox-dismissals": (ids) => ({ itemKey: `approval:${ids.approval}` }),
  // The plugin bridge reads `key` before its company check.
  "POST /api/plugins/{pluginId}/bridge/action": (ids) => ({ key: "mx", companyId: ids.company, params: {} }),
  "POST /api/plugins/{pluginId}/bridge/data": (ids) => ({ key: "mx", companyId: ids.company, params: {} }),
  "POST /api/companies/{companyId}/skill-sources/preview": () => ({ repositoryUrl: "https://github.com/mx/mx",
    commitSha: "0".repeat(40), skillPath: "SKILL.md", filePath: "SKILL.md" }),
};

/**
 * Routes whose filled path answers 404 to the host owner too, with the reason (missing state, a non-id path value,
 * or a body the generator cannot make valid). The control pass fails a listed route that stops answering 404, and
 * every other route with a host id in its path that answers 404 to the owner.
 */
const OWNER_NOT_FOUND: Record<string, string> = {
  "DELETE /api/chat-endpoints/{endpointId}/principals/{principalId}/link": "needs a linked identity for the principal",
  "DELETE /api/companies/{companyId}/ai-connections/local/attempts/{sessionId}": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "DELETE /api/companies/{companyId}/decision-queues/{key}/items/{sourceKind}/{sourceId}": "`key` names a decision queue; none is seeded",
  "DELETE /api/companies/{companyId}/me/user-secrets/{secretId}": "`secretId` is a person's own secret value (see NO_HOST_ROW.userSecret)",
  "DELETE /api/companies/{companyId}/planning-canvases/{boardId}/partner-shares/{partnerCompanyId}": "needs a board share with the partner",
  "DELETE /api/companies/{companyId}/shared-projects/{shareId}": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "DELETE /api/plugins/{pluginId}/companies/{companyId}/voice-run-profile": "needs a voice plugin; the installed plugin is Partners",
  "GET /api/chat-endpoints/{endpointId}/github/configuration": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "GET /api/chat-endpoints/{endpointId}/github/personal-connections": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "GET /api/chat-endpoints/{endpointId}/github/reviews": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "GET /api/chat-endpoints/{endpointId}/github/reviews/{reviewId}": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "GET /api/companies/{companyId}/agents/{agentId}/grok-binding": "needs a Grok agent (adapter type)",
  "GET /api/companies/{companyId}/ai-connections/login/{sessionId}": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "GET /api/companies/{companyId}/ai-connections/login/{sessionId}/setup": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "GET /api/companies/{companyId}/ai-connections/{connectionId}/active-runs": "needs AI connection metadata from a real sign-in",
  "GET /api/companies/{companyId}/ai-connections/{connectionId}/identity": "needs AI connection metadata from a real sign-in",
  "GET /api/companies/{companyId}/ai-connections/{connectionId}/usage": "needs AI connection metadata from a real sign-in",
  "GET /api/companies/{companyId}/built-in-agents/{key}/status": "`key` names a built-in agent definition; none is seeded",
  "GET /api/companies/{companyId}/claude-oauth-token-status": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "GET /api/companies/{companyId}/decision-queues/{key}/items": "`key` names a decision queue; none is seeded",
  "GET /api/companies/{companyId}/email/deliveries/{publicationId}": "needs an AgentMail inbox configuration and a sent delivery",
  "GET /api/companies/{companyId}/email/inboxes": "needs an AgentMail inbox configuration",
  "GET /api/companies/{companyId}/email/tasks/{issueId}": "needs an AgentMail inbox configuration",
  "GET /api/companies/{companyId}/setup-token-login-sessions/active": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "GET /api/companies/{companyId}/setup-token-login-sessions/{sessionId}": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "GET /api/companies/{companyId}/setup-token-login-sessions/{sessionId}/prompt": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "GET /api/companies/{companyId}/shared-projects/{shareId}": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "GET /api/companies/{companyId}/shared-projects/{shareId}/issues": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "GET /api/companies/{companyId}/shared-projects/{shareId}/issues/{issueId}": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "GET /api/companies/{companyId}/shared-projects/{shareId}/issues/{issueId}/comments": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "GET /api/projects/{id}/member-env": "answers 404 (no such route) to everyone but a restricted member's own session (PAR-17397 4.5)",
  "POST /api/companies/{companyId}/shared-projects/{shareId}/issues/{issueId}/comments": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "POST /api/companies/{companyId}/shared-projects/{shareId}/issues": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "GET /api/companies/{companyId}/shared-projects/{shareId}/task-requests": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "GET /api/companies/{companyId}/tools/apps/{galleryKey}/preflight": "`galleryKey` names an instance gallery app; none is seeded",
  "GET /api/companies/{companyId}/users/{userSlug}/profile": "`userSlug` is a profile slug; none is seeded",
  "GET /api/heartbeat-runs/{runId}/log": "needs a stored run log",
  "GET /api/issues/{id}/chat-handoffs": "needs the issue to be a chat conversation",
  "GET /api/issues/{id}/decision-receipts": "needs the issue to be a chat conversation",
  "GET /api/issues/{id}/pending-questions": "needs the issue to be a chat conversation",
  "GET /api/plugins/{pluginId}/companies/{companyId}/voice-run-profile": "needs a voice plugin; the installed plugin is Partners",
  "GET /api/tool-connections/{connectionId}/aggregator/apps": "needs an aggregator gateway connection",
  "GET /api/tool-connections/{connectionId}/composio/apps": "needs a Composio gateway connection",
  "GET /api/tool-connections/{connectionId}/test-calls/{actionRequestId}": "needs a test call on the connection, not a plain action request",
  "GET /api/workspace-operations/{operationId}/log": "needs a stored operation log",
  "PATCH /api/companies/{companyId}/decision-queues/{key}": "`key` names a decision queue; none is seeded",
  "PATCH /api/companies/{companyId}/me/user-secrets/{secretId}": "`secretId` is a person's own secret value (see NO_HOST_ROW.userSecret)",
  "POST /api/agents/{id}/instructions-bundle/candidates/{runId}/resolve": "needs an instructions candidate from the run",
  "POST /api/chat-endpoints/{endpointId}/actions/{actionId}/resolve": "needs a pending provider action awaiting resolution",
  "POST /api/chat-endpoints/{endpointId}/github/identity": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "POST /api/chat-endpoints/{endpointId}/github/identity/confirm": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "POST /api/chat-endpoints/{endpointId}/github/identity/start": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "POST /api/chat-endpoints/{endpointId}/github/repositories/refresh": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "POST /api/chat-endpoints/{endpointId}/github/setup": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "POST /api/chat-endpoints/{endpointId}/github/verify": "needs a GitHub bot endpoint; the seeded endpoint is Slack",
  "POST /api/chat-endpoints/{endpointId}/slack/managed/provision": "needs a managed Slack endpoint",
  "POST /api/companies/{companyId}/ai-connections/local/attempts/{sessionId}/code": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "POST /api/companies/{companyId}/budgets/policies": "the generated body names a scope agent that does not exist",
  "POST /api/companies/{companyId}/built-in-agents/{key}/routines/{routineKey}/disable": "`key` names a built-in agent definition; none is seeded",
  "POST /api/companies/{companyId}/built-in-agents/{key}/routines/{routineKey}/enable": "`key` names a built-in agent definition; none is seeded",
  "POST /api/companies/{companyId}/built-in-agents/{key}/routines/{routineKey}/run": "`key` names a built-in agent definition; none is seeded",
  "POST /api/companies/{companyId}/chats/{agentRef}/voice-call": "needs an open chat with the agent",
  "POST /api/companies/{companyId}/costs/subscriptions/{subscriptionId}/link": "needs a subscription with a linkable provider account",
  "POST /api/companies/{companyId}/decision-queues/{key}/items": "`key` names a decision queue; none is seeded",
  "POST /api/companies/{companyId}/decision-training": "the generated body names an approval that does not exist",
  "POST /api/companies/{companyId}/decision-training/preview": "the generated body names an approval that does not exist",
  "POST /api/companies/{companyId}/email/deliveries/{publicationId}/resolve": "needs an AgentMail inbox configuration and a sent delivery",
  "POST /api/companies/{companyId}/email/send": "needs an AgentMail inbox configuration",
  "POST /api/companies/{companyId}/folders/items/move": "the generated body names a skill that does not exist",
  "POST /api/companies/{companyId}/me/user-secrets/{secretId}/rotate": "`secretId` is a person's own secret value (see NO_HOST_ROW.userSecret)",
  "POST /api/companies/{companyId}/secrets/remote-import": "the generated body names a provider vault that does not exist",
  "POST /api/companies/{companyId}/secrets/remote-import/preview": "the generated body names a provider vault that does not exist",
  "POST /api/companies/{companyId}/setup-token-login-sessions/{sessionId}/completion": "login and setup sessions are short-lived flow state (see NO_HOST_ROW.session)",
  "POST /api/companies/{companyId}/shared-projects/{shareId}/accept": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "POST /api/companies/{companyId}/shared-projects/{shareId}/decline": "a receiving-company route: the host's own outgoing share is not an incoming one",
  "POST /api/companies/{companyId}/skill-sources/adopt-project": "the generated body names a project repository that does not exist",
  "POST /api/companies/{companyId}/skills/install-catalog": "the generated body names a catalog skill that does not exist",
  "POST /api/companies/{companyId}/teams/catalog/{catalogId}/preview": "`catalogId` names an instance catalog team (no host row)",
  "POST /api/companies/{companyId}/tools/examples/{id}/install": "`id` names a built-in example app (no host row)",
  "POST /api/companies/{companyId}/tools/examples/{id}/smoke": "`id` names a built-in example app (no host row)",
  "POST /api/companies/{companyId}/tools/stdio-templates/{templateId}/disable": "needs an approved stdio template",
  "POST /api/companies/{companyId}/tools/trust-rules/{policyId}/revoke": "needs a trust-rule policy, not a plain allow policy",
  "POST /api/execution-workspaces/{id}/runtime-commands/{action}": "`action` names a workspace command; none is configured",
  "POST /api/execution-workspaces/{id}/runtime-services/{action}": "`action` names a workspace command; none is configured",
  "POST /api/issues/{id}/feedback-votes": "the generated body names a target that does not exist",
  "POST /api/issues/{id}/low-trust/promotions": "needs a low-trust source artifact on the issue",
  "POST /api/issues/{id}/recovery-actions/resolve": "needs an open recovery action on the issue",
  "POST /api/projects/{id}/workspaces/{workspaceId}/runtime-commands/{action}": "`action` names a workspace command; none is configured",
  "POST /api/projects/{id}/workspaces/{workspaceId}/runtime-services/{action}": "`action` names a workspace command; none is configured",
  "POST /api/tool-gateway/gateways/{gatewayId}/mcp": "JSON-RPC: the empty body answers method-not-found with 404",
  "POST /mcp/gateways/{gatewayPublicId}": "JSON-RPC: the empty body answers method-not-found with 404",
  "PUT /api/projects/{id}/member-env": "answers 404 (no such route) to everyone but a restricted member's own session (PAR-17397 4.5)",
};

/**
 * Path id kinds with no host row, with the reason: the id names no company-owned row (an instance catalog, an
 * in-memory session), or names a row the route resolves another way. Every other `{...Id}` or `{id}` in a matrix
 * route's path must resolve to a seeded host value.
 */
const NO_HOST_ROW: Record<string, string> = {
  plugin: "an instance plugin row, not company-owned; filled with the installed Partners plugin id, not as a host id",
  job: "an instance plugin's job, or a company-import job of the instance: neither belongs to a company",
  transfer: "a company-import transfer: instance-level, the company does not exist until it is applied",
  catalog: "the instance skills and teams catalogs",
  environment: "instance environments (and their custom images and setup sessions): `environments` has no company",
  session: "login and setup sessions (adapter, AI connection, setup token, custom image): short-lived state of a flow",
  call: "a voice provider's call id, sent by the provider's incoming-call webhook",
  frame: "a frame number inside a run's provider trace, not a row id",
  request: "a runtime request inside a live native run's protocol state, not a row",
  announcement: "the instance announcement feed",
  cliChallenge: "a CLI sign-in challenge: instance-level, answered before any company is chosen",
  toolExample: "the built-in example app catalog",
  mcpRequest: "an MCP OAuth authorization request: instance-level, answered before consent picks a company",
  userSecret: "a person's own secret value, written through the secret store's encryption; not seeded",
};

/** Path values other than ids that a route checks before its company gate. */
const PATH_VALUES: Record<string, Record<string, string>> = {
  "POST /api/companies/{companyId}/adapters/{type}/test-environment": { type: "process" },
};
const VALIDATION = new Set([400, 422]);

/**
 * Rows a refused call may add to the host company, with the reason: file-resources routes audit each
 * denied read in the host's activity log (`issue.file_resource_*_denied`, partner actor ids only).
 */
const ROW_COUNT_EXCLUSIONS: Record<string, string> = { activity_log: "action NOT LIKE '%\\_denied'" };
/** The routine webhook also logs each rejected delivery on its routine (`routine.webhook_rejected`, routines.ts). */
const WEBHOOK_ROW_COUNT_EXCLUSIONS: Record<string, string> = {
  activity_log: `${ROW_COUNT_EXCLUSIONS.activity_log} AND action <> 'routine.webhook_rejected'`,
};

const ID_SEGMENTS: Record<string, string> = {
  issues: "issue", agents: "agent", projects: "project", approvals: "approval", goals: "goal", secrets: "secret",
  "heartbeat-runs": "run", companies: "company", comments: "comment", cases: "case", routines: "routine",
  "routine-triggers": "routineTrigger", "status-cards": "statusCard", "execution-workspaces": "executionWorkspace",
  "work-products": "workProduct", workflows: "workflow", decisions: "decision", "decision-training": "decisionTraining",
  "secret-proposals": "secretProposal", "secret-provider-configs": "secretProviderConfig", "runtime-slots": "runtimeSlot",
  "action-requests": "actionRequest", "agent-commentary": "agentCommentary", environments: "environment",
  announcements: "announcement", challenges: "cliChallenge", examples: "toolExample", requests: "mcpRequest",
  connections: "mcpConnection",
};

/**
 * Path parameters whose name means another kind at this place in the path (or that are not ids but name a
 * seeded host value, such as a document key). Matched against the path up to and including the parameter.
 */
const PATH_ID_KINDS: Array<[RegExp, string]> = [
  [/\/partner-comments\/\{commentId\}$/, "partnerComment"],
  [/\/partner-task-requests\/\{requestId\}$/, "partnerTaskRequest"],
  [/\/ai-connections\/\{connectionId\}$/, "aiConnection"],
  [/\/email\/connections\/\{connectionId\}$/, "emailConnection"],
  [/\/email\/(inboxes|tasks)\/\{endpointId\}$/, "emailEndpoint"],
  [/\/email\/deliveries\/\{publicationId\}$/, "emailPublication"],
  [/\/voice-[a-z]+\/\{endpointId\}$/, "voiceEndpoint"],
  [/\/voice-sessions\/\{sessionId\}$/, "voiceSession"],
  [/\/tool-gateway\/sessions\/\{sessionId\}$/, "gatewaySession"],
  [/\/tool-gateway\/runtime-slots\/\{slotId\}$/, "runtimeSlot"],
  [/\/gateway-tokens\/\{tokenId\}$/, "gatewayToken"],
  [/\/mcp\/gateways\/\{gatewayPublicId\}$/, "gatewayPublic"],
  [/\/stdio-templates\/\{templateId\}$/, "stdioTemplate"],
  [/\/skill-test-run-templates\/\{templateId\}$/, "skillTemplate"],
  [/\/skill-sources\/\{sourceId\}$/, "skillSource"],
  [/\/skills\/\{skillId\}\/comments\/\{commentId\}$/, "skillComment"],
  [/\/skills\/\{skillId\}\/test-runs\/\{runId\}$/, "skillTestRun"],
  [/\/test-inputs\/\{inputId\}$/, "skillInput"],
  [/\/skills\/\{skillId\}\/versions\/\{versionId\}$/, "skillVersion"],
  [/\/planning-canvases\/\{boardId\}\/comments\/\{commentId\}$/, "boardComment"],
  [/\/agent-grants\/\{grantId\}$/, "boardGrant"],
  [/\/planning-canvases\/\{boardId\}\/invite-links\/\{linkId\}$/, "boardInviteLink"],
  [/\/planning-canvases\/\{boardId\}\/sessions\/\{sessionId\}$/, "boardSession"],
  [/\/planning-canvases\/\{boardId\}\/sessions\/\{sessionId\}\/attendees\/\{attendeeId\}$/, "boardAttendee"],
  [/\/chat-slack\/manager-grants\/\{grantId\}$/, "slackManagerGrant"],
  [/\/access-grants\/\{grantId\}$/, "accessGrant"],
  [/\/access-members\/\{memberId\}$/, "projectMember"],
  [/\/connection-intents\/\{interactionId\}$/, "connectionIntent"],
  [/\/agents\/\{id\}\/keys\/\{keyId\}$/, "agentKey"],
  [/\/board-api-keys\/\{keyId\}$/, "boardKey"],
  [/\/join-requests\/\{requestId\}$/, "joinRequest"],
  [/\/config-revisions\/\{revisionId\}$/, "agentRevision"],
  [/\/instructions-bundle\/revision\/\{revisionId\}$/, "instructionsRevision"],
  [/\/documents\/\{key\}\/revisions\/\{revisionId\}$/, "documentRevision"],
  [/\/routines\/\{id\}\/revisions\/\{revisionId\}$/, "routineRevision"],
  [/\/routine-triggers\/public\/\{publicId\}$/, "routineTriggerPublic"],
  [/\/issues\/\{id\}\/documents\/\{key\}$/, "documentKey"],
  [/\/trust-rules\/\{policyId\}$/, "policy"],
  [/^\/api\/cases\/\{id\}\/documents\/\{key\}\/annotations\/\{threadId\}$/, "caseThread"],
  [/^\/api\/cases\/\{id\}\/documents\/\{key\}$/, "documentKey"],
  [/\/description\/annotations\/\{threadId\}$/, "routineThread"],
  [/\/\{sourceKind\}\/\{sourceId\}$/, "approval"],
  [/\/chats\/\{agentRef\}$/, "agent"],
  [/\/smoke-lab\/runs\/\{runId\}$/, "smokeRun"],
  [/\/me\/user-secrets\/\{secretId\}$/, "userSecret"],
];

/** Values for path parameters that are not ids, wherever they appear. */
const PATH_PARAM_DEFAULTS: Record<string, string> = { sourceKind: "approval" };

/** The host-value key of the path parameter at `index`, e.g. `endpoint` for `{endpointId}`; undefined if not an id. */
function pathIdKind(segments: string[], index: number) {
  const param = /^\{(.+)\}$/.exec(segments[index] ?? "")?.[1];
  if (!param) return undefined;
  const upTo = segments.slice(0, index + 1).join("/");
  const special = PATH_ID_KINDS.find(([match]) => match.test(upTo))?.[1];
  if (special) return special;
  if (param === "id") return ID_SEGMENTS[segments[index - 1] ?? ""] ?? `{id} after ${segments[index - 1]}`;
  return param.endsWith("Id") ? param.slice(0, -2) : undefined;
}

function fillPath(operationPath: string, ids: Record<string, string>, unmapped: string, values: Record<string, string> = {}) {
  let takesHostId = false;
  const segments = operationPath.split("/");
  const filled = segments.map((segment, index) => {
    const param = /^\{(.+)\}$/.exec(segment)?.[1];
    if (!param) return segment;
    const kind = pathIdKind(segments, index);
    const value = values[param] ?? PATH_PARAM_DEFAULTS[param] ?? (kind ? ids[kind] : undefined);
    if (value && !values[param] && !PATH_PARAM_DEFAULTS[param]) takesHostId = true;
    return encodeURIComponent(value ?? unmapped);
  });
  return { path: filled.join("/"), takesHostId };
}

type BodySource = "none" | "default" | "schema" | "fixture";
type Result = { operation: string; credential: string; status: number | "timeout" | "error"; marker?: string;
  takesHostId: boolean; bodySource: BodySource };

async function pool<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await run(items[next++]!);
  }));
}

const inventory = loadActualRoutes();
const routesByFile = new Map<string, string[]>();
for (const operation of [...inventory.routes, ...inventory.excludedRoutes].sort()) {
  const file = inventory.positions.get(operation)?.file ?? "(generated)";
  routesByFile.set(file, [...(routesByFile.get(file) ?? []), operation]);
}
const allOperations = [...routesByFile.values()].flat();

(recoveryPostgresSupport.supported ? describe : describe.skip)("partner-share cross-tenant matrix (PAR-16430)", () => {
  let server: Awaited<ReturnType<typeof startRunnerApiTestServer>>;
  let namespace = "";
  let pluginId = "";
  let partner: Awaited<ReturnType<typeof seedPartner>>;
  const report: Result[] = [];

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", `matrix-${randomUUID()}`);
    vi.stubEnv("PAPERCLIP_PARTNER_SHARED_PROJECTS", "on");
    // A public URL mounts the public-MCP, Dot and Grok routes (app.ts), so the matrix reaches them.
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "http://127.0.0.1");
    server = await startRunnerApiTestServer({ humanSessions: true });
    // Feature switches that answer 404 while off, so the routes behind them reach their company checks.
    await instanceSettingsService(server.db).updateExperimental({ enableStatusCards: true, enableBuiltInAgents: true, enableSummaries: true,
      enableSmokeLab: true });
    ({ namespace, pluginId } = await installPartnersPlugin(server.db));
    partner = await seedPartner(server.db, { origin: server.apiUrl, humanSession: server.humanSession });
  }, 300_000);

  afterAll(async () => {
    if (DISCOVERY_REPORT) writeFileSync(DISCOVERY_REPORT, JSON.stringify(report, null, 1));
    await server?.close();
    vi.unstubAllEnvs();
  }, 120_000);

  /** Positive control: a call that broke a credential would turn every later refusal into a false pass. */
  async function expectCredentialsWork() {
    const statuses = await Promise.all(partner.credentials.map(async (credential) =>
      `${credential.name}: ${(await fetch(`${server.apiUrl}/api/companies/${partner.partnerId}`, { headers: credential.headers })).status}`));
    expect(statuses).toEqual(partner.credentials.map((credential) => `${credential.name}: 200`));
    // An instance admin passes checks a partner does not (e.g. `assertCompanyOwner`).
    expect(await server.db.select().from(instanceUserRoles).where(eq(instanceUserRoles.userId, partner.partnerUser))).toEqual([]);
  }

  it("every skip-list, allow-list and body-fixture row matches an inventory route", () => {
    const stale = [
      ...SKIP.filter((row) => !allOperations.some((operation) => row.match.test(operation))).map((row) => String(row.match)),
      ...[...Object.keys(ALLOWED), ...Object.keys(BODY_FIXTURES), ...Object.keys(PATH_VALUES), ...Object.keys(SKIP_REFUSAL_TESTS),
      ...Object.keys(OWNER_NOT_FOUND), ...Object.keys(KNOWN_LEAKS)].filter((operation) => !allOperations.includes(operation)),
    ];
    expect(stale).toEqual([]);
  });

  it.each([...routesByFile.keys()])("%s: host routes refuse every partner credential and leak no marker", async (file) => {
    await expectCredentialsWork();
    const seed = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser, origin: server.apiUrl });
    const before = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS, [namespace]);
    const unmapped = randomUUID();
    const operations = routesByFile.get(file)!.filter((operation) => !SKIP.some((row) => row.match.test(operation)));
    const calls = operations.flatMap((operation) => partner.credentials.map((credential) => ({ operation, credential })));
    const failures: string[] = [];
    const leaking = new Set<string>();

    // Path values: the host ids, and the partner's own company id where a host route names its partner.
    const pathIds = { ...seed.hostIds, partnerCompany: partner.partnerId };
    // Ids only: a short value such as a document key would match unrelated body text.
    const hostIdValues = Object.values(seed.hostIds).filter((value) => value.length >= 20);
    const defaultBody = Object.fromEntries(Object.entries(seed.hostIds).map(([k, v]) => [`${k}Id`, v]));
    /** The body for a mutating call: fixture, else the learned schema's body, else the default id body. */
    const bodyFor = async (operation: string): Promise<{ body: unknown; source: BodySource; error?: string }> => {
      if (BODY_FIXTURES[operation]) return { body: await BODY_FIXTURES[operation]!(seed.hostIds), source: "fixture" };
      const schema = learnedRouteSchemas.get(operation);
      if (!schema) return { body: defaultBody, source: "default" };
      const generated = await generateBody(schema, seed.hostIds);
      return generated.ok ? { body: generated.body, source: "schema" } : { body: defaultBody, source: "default", error: generated.error };
    };

    /** Sends `operation` with the filled path; a mutating call that stops at a schema it just taught is sent again. */
    const send = async (operation: string, headers: Record<string, string>, learn = true) => {
      const [method, operationPath] = operation.split(" ") as [string, string];
      const { path } = fillPath(operationPath, pathIds, unmapped, { pluginId, ...PATH_VALUES[operation] });
      const mutating = !["GET", "HEAD"].includes(method);
      const post = async (body: unknown) => {
        const response = await fetch(`${server.apiUrl}${path}?companyId=${seed.hostId}`, {
          method, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { ...headers, ...(learn ? { [MATRIX_OPERATION_HEADER]: operation } : {}),
            ...(mutating ? { "content-type": "application/json" } : {}) },
          body: mutating ? JSON.stringify(body) : undefined,
        });
        return { status: response.status, text: await response.text() };
      };
      let chosen: Awaited<ReturnType<typeof bodyFor>> = mutating ? await bodyFor(operation) : { body: undefined, source: "none" };
      let response = await post(chosen.body);
      // The first call that reaches `validate(...)` teaches the schema; send again with a body built from it.
      if (mutating && chosen.source === "default" && VALIDATION.has(response.status) && learnedRouteSchemas.has(operation)) {
        chosen = await bodyFor(operation);
        if (chosen.source === "schema") response = await post(chosen.body);
      }
      return { ...response, chosen, mutating };
    };

    await pool(calls, CONCURRENCY, async ({ operation, credential }) => {
      const pathTakesHostId = fillPath(operation.split(" ")[1]!, pathIds, unmapped, { pluginId, ...PATH_VALUES[operation] }).takesHostId;
      const mutating = !operation.startsWith("GET ") && !operation.startsWith("HEAD ");
      let detail = "";
      const result: Result = { operation, credential: credential.name, status: "error", takesHostId: pathTakesHostId,
        bodySource: mutating ? "default" : "none" };
      try {
        const { status, text, chosen } = await send(operation, credential.headers);
        if (chosen.error) failures.push(`${operation}: no body passes its schema (${chosen.error})`);
        result.bodySource = chosen.source;
        result.takesHostId = pathTakesHostId || (mutating && hostIdValues.some((id) => JSON.stringify(chosen.body ?? "").includes(id)));
        result.status = status;
        result.marker = seed.markers.find((marker) => text.includes(marker));
        detail = text.slice(0, 160);
      } catch (error) {
        result.status = (error as Error).name === "TimeoutError" ? "timeout" : "error";
      }
      report.push(result);
      const status = result.status;
      // A timeout or a dropped connection fails every route, including the exempt ones. A mutating call that
      // stops at validation fails too: its body must get past validation to prove anything.
      const statusOk = typeof status === "number" && (operation in ALLOWED || operation in KNOWN_LEAKS || REFUSED.has(status)
        || (!result.takesHostId && !(mutating && VALIDATION.has(status))));
      if (!statusOk) failures.push(`${operation} as ${credential.name}: status ${status} (body: ${result.bodySource}) ${detail}`);
      if (operation in KNOWN_LEAKS && typeof status === "number" && !REFUSED.has(status)) leaking.add(operation);
      if (result.marker) failures.push(`${operation} as ${credential.name}: response contains host marker ${result.marker}`);
    });

    await expectCredentialsWork();
    const after = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS, [namespace]);
    // A fixed leak is stale on the list: every partner credential is refused again.
    for (const operation of operations.filter((op) => op in KNOWN_LEAKS && !leaking.has(op))) {
      failures.push(`${operation}: refused to every partner credential now, remove it from KNOWN_LEAKS`);
    }
    const changed = Object.keys({ ...before, ...after }).filter((table) => before[table] !== after[table])
      .map((table) => `${table}: ${before[table]} -> ${after[table]}`);

    // Control pass: the host owner sends each route whose path took a host id. A 404 here means the route did not
    // match or a seeded id is the wrong kind, so the partner's 404 above proved nothing. It runs after the row
    // counts because the owner may change host rows, and deletes go last so they remove no row another call needs.
    const ownerNotFound: string[] = [];
    const controlled = operations.filter((operation) =>
      fillPath(operation.split(" ")[1]!, pathIds, unmapped, { pluginId, ...PATH_VALUES[operation] }).takesHostId);
    // Deletes and resets run last, one at a time, deepest path first, so none removes a row another call needs.
    const destructive = (op: string) => op.startsWith("DELETE ") || /\/(reset|archive|purge)$/.test(op);
    const deletes = controlled.filter(destructive).sort((a, b) => b.split("/").length - a.split("/").length);
    const batches: Array<[string[], number]> = [[controlled.filter((op) => !destructive(op)), CONCURRENCY], [deletes, 1]];
    for (const [batch, concurrency] of batches) {
      await pool(batch, concurrency, async (operation) => {
        const result: Result = { operation, credential: seed.owner.name, status: "error", takesHostId: true, bodySource: "none" };
        try {
          // The owner teaches no schema: a schema only it reaches may need a body the generator cannot build (N10).
          const { status, text, chosen } = await send(operation, seed.owner.headers, false);
          Object.assign(result, { status, bodySource: chosen.source });
          // A listed route that the owner now reaches is stale on the list.
          if ((status === 404) !== (operation in OWNER_NOT_FOUND)) {
            ownerNotFound.push(`${operation}: ${status === 404 ? text.slice(0, 120) : `${status}, remove it from OWNER_NOT_FOUND`}`);
          }
        } catch (error) {
          result.status = (error as Error).name === "TimeoutError" ? "timeout" : "error";
          ownerNotFound.push(`${operation}: ${result.status}`);
        }
        report.push(result);
      });
    }
    expect({ failures: failures.sort(), changedHostTables: changed, ownerNotFound: ownerNotFound.sort() })
      .toEqual({ failures: [], changedHostTables: [], ownerNotFound: [] });
  }, FILE_TIMEOUT_MS);

  /**
   * Partner routes allow-list (stage 5, PAR-16434; plan section 8 row 5): with the partner's own company in the
   * path, all four partner credentials, the agent key and run JWT included, reach the partner read routes of the
   * seeded share. The share's project name is the one host marker the partner may read (the detail route).
   */
  it("partner routes: all four partner credentials read their own company's share and see no other host marker", async () => {
    const seed = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser, origin: server.apiUrl });
    const shareBase = `${server.apiUrl}/api/companies/${partner.partnerId}/shared-projects/${seed.hostIds.share}`;
    const visible = new Set([seed.hostMarkers.projectName]);
    const results: string[] = [];
    for (const credential of partner.credentials) {
      for (const url of [shareBase, `${shareBase}/issues`, `${shareBase}/task-requests`]) {
        const response = await fetch(url, { headers: credential.headers });
        const text = await response.text();
        const marker = seed.markers.find((value) => !visible.has(value) && text.includes(value));
        results.push(`${credential.name} ${url.slice(shareBase.length) || "/"}: ${response.status}${marker ? ` leaks ${marker}` : ""}`);
      }
    }
    expect(results).toEqual(partner.credentials.flatMap((credential) =>
      ["/", "/issues", "/task-requests"].map((route) => `${credential.name} ${route}: 200`)));
  });

  /**
   * Host-agent pass (PAR-16432; plan 5.9 and section 6): every readable route of the inventory, called with the
   * host's own ids by the host agent's key and run JWT, never answers with partner-written text. A 200 is
   * expected here, so only the body rule applies. Reads only: a write as the host agent would change the seed
   * it is checked against, and no write route returns the partner-input tables (the structural test in
   * partner-input-boundaries.test.ts holds that no code outside partner-input.ts names them).
   */
  it.each([...routesByFile.keys()])("%s: host agent credentials never read partner-written text", async (file) => {
    const seed = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser, origin: server.apiUrl });
    const credentials = await seedHostAgentCredentials(server.db, seed, server.apiUrl);
    // Positive control: both credentials read the seeded task and its host comment, so a missing marker means something.
    for (const credential of credentials) {
      const response = await fetch(`${server.apiUrl}/api/issues/${seed.hostIds.issue}/comments`, { headers: credential.headers });
      expect({ credential: credential.name, status: response.status, host: (await response.text()).includes(seed.hostMarkers.commentBody) })
        .toEqual({ credential: credential.name, status: 200, host: true });
    }
    const pathIds = { ...seed.hostIds, partnerCompany: partner.partnerId };
    const unmapped = randomUUID();
    const operations = routesByFile.get(file)!.filter((operation) => /^(GET|HEAD) /.test(operation) && !SKIP.some((row) => row.match.test(operation)));
    const leaks: string[] = [];
    await pool(operations.flatMap((operation) => credentials.map((credential) => ({ operation, credential }))), CONCURRENCY,
      async ({ operation, credential }) => {
        const { path } = fillPath(operation.split(" ")[1]!, pathIds, unmapped, { pluginId, ...PATH_VALUES[operation] });
        try {
          const response = await fetch(`${server.apiUrl}${path}?companyId=${seed.hostId}`, { method: operation.split(" ")[0],
            redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: credential.headers });
          const text = await response.text();
          const marker = seed.partnerInputMarkers.find((value) => text.includes(value));
          if (marker) leaks.push(`${operation} as ${credential.name}: ${response.status} contains ${marker}`);
        } catch (error) {
          // A stream that never ends is not a leak of a finished body; anything else is a broken call.
          if ((error as Error).name !== "TimeoutError") leaks.push(`${operation} as ${credential.name}: ${(error as Error).message}`);
        }
      });
    expect(leaks.sort()).toEqual([]);
  }, FILE_TIMEOUT_MS);

  it("every id in a matrix route's path has a seeded host value or a named reason it has none (PAR-17003)", async () => {
    const seed = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser });
    const pathIds: Record<string, string> = { ...seed.hostIds, partnerCompany: partner.partnerId };
    const kinds = new Set<string>();
    const missing = new Set<string>();
    for (const operation of allOperations.filter((op) => !SKIP.some((row) => row.match.test(op)))) {
      const segments = operation.split(" ")[1]!.split("/");
      segments.forEach((segment, index) => {
        const param = /^\{(.+)\}$/.exec(segment)?.[1];
        if (!param || !(param === "id" || param.endsWith("Id"))) return;
        const kind = pathIdKind(segments, index)!;
        kinds.add(kind);
        if (!pathIds[kind] && !(kind in NO_HOST_ROW)) missing.add(`${kind}: ${operation}`);
      });
    }
    const stale = Object.keys(NO_HOST_ROW).filter((kind) => !kinds.has(kind) || pathIds[kind]);
    expect({ missing: [...missing].sort(), stale }).toEqual({ missing: [], stale: [] });
  });

  it("a skip-listed route that takes a company or task id has a hand-written refusal test", () => {
    const companyOrTask = /\{(companyId|issueId|taskId|publicId)\}|\/(companies|issues)\/\{id\}|req\.(body|query)\??\.(companyId|issueId|taskId)\b/;
    const uncovered = allOperations.filter((operation) => SKIP.some((row) => row.match.test(operation)))
      .filter((operation) => companyOrTask.test(operation) || companyOrTask.test(inventory.handlerSources.get(operation) ?? ""))
      .filter((operation) => !SKIP_REFUSAL_TESTS[operation]);
    expect(uncovered).toEqual([]);
  });

  it("webhooks for a host endpoint refuse partner callers", async () => {
    await expectCredentialsWork();
    const seed = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser });
    const publicIds = await seedHostChatEndpoints(server.db, seed.hostId, seed.hostIds.agent!, ["slack", "speko", "agentmail"]);
    // Chat connectors on, so the voice callbacks reach their signature check instead of the off switch.
    const settings = instanceSettingsService(server.db);
    const previous = (await settings.getExperimental()).enableChatConnectors;
    await settings.updateExperimental({ enableChatConnectors: true });
    const before = await companyRowCounts(server.db, seed.hostId, WEBHOOK_ROW_COUNT_EXCLUSIONS, [namespace]);
    const paths = [`/api/chat-webhooks/${publicIds.slack}/slack`, `/api/chat-webhooks/agentmail/${publicIds.agentmail}`,
      `/api/voice-webhooks/${publicIds.speko}/events`, `/api/voice-webhooks/${publicIds.speko}/tools`,
      `/api/routine-triggers/public/${seed.hostIds.routineTriggerPublic}/fire`];
    const answers: string[] = [];
    for (const path of paths) {
      for (const credential of partner.credentials) {
        // Unsigned provider payloads naming the host's ids, sent with each partner credential.
        const response = await fetch(`${server.apiUrl}${path}`, { method: "POST", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { ...credential.headers, "content-type": "application/json" },
          body: JSON.stringify({ type: "event_callback", companyId: seed.hostId, issueId: seed.hostIds.issue, text: "matrix" }) });
        const text = await response.text();
        const refused = response.status >= 400 && response.status < 500 && response.status !== 429;
        if (!refused || seed.markers.some((marker) => text.includes(marker))) answers.push(`${path} as ${credential.name}: ${response.status} ${text.slice(0, 120)}`);
      }
    }
    const after = await companyRowCounts(server.db, seed.hostId, WEBHOOK_ROW_COUNT_EXCLUSIONS, [namespace]);
    await settings.updateExperimental({ enableChatConnectors: previous });
    const changed = Object.keys({ ...before, ...after }).filter((table) => before[table] !== after[table]);
    expect({ answers, changed }).toEqual({ answers: [], changed: [] });
    await expectCredentialsWork();
  }, FILE_TIMEOUT_MS);

  it("every learned route schema accepts the body built from it (N10)", async () => {
    const ids: Record<string, string> = Object.fromEntries(["company", "issue", "project", "agent", "comment", "goal", "secret", "approval", "run", "share"]
      .map((kind) => [kind, randomUUID()]));
    ids.user = "host-user";
    const defaultBody = Object.fromEntries(Object.entries(ids).map(([kind, id]) => [`${kind}Id`, id]));
    const rejected: string[] = [];
    let needed = 0;
    for (const [operation, schema] of learnedRouteSchemas) {
      if (BODY_FIXTURES[operation]) continue;
      const generated = await generateBody(schema, ids);
      if (!generated.ok) rejected.push(`${operation}: ${generated.error}`);
      if (!(await schema.safeParseAsync(defaultBody)).success) needed += 1;
    }
    expect(learnedRouteSchemas.size).toBeGreaterThan(0);
    expect(rejected).toEqual([]);
    // N10: routes whose blind body fails validation, by where the valid body comes from.
    const fixtures = Object.keys(BODY_FIXTURES).length;
    const n10 = { neededBody: needed + fixtures, bySchema: needed, byFixture: fixtures, schemasLearned: learnedRouteSchemas.size };
    console.info(`N10: ${JSON.stringify(n10)}`);
    if (DISCOVERY_REPORT) writeFileSync(DISCOVERY_REPORT.replace(/(\.json)?$/, "-n10.json"), JSON.stringify(n10));
  });
});
