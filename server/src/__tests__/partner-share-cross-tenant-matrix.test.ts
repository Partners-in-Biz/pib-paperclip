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
  companyRowCounts, installPartnersPlugin, seedHost, seedHostChatEndpoints, seedPartner,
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
};

/** Routes that take a host id and may answer something other than 401/403/404, with the reason. */
const ALLOWED: Record<string, string> = {
  "GET /api/companies/{companyId}/environments": "instance environments; `companyId` is not read (assertCanReadInstanceEnvironments)",
  "GET /api/companies/{companyId}/environments/capabilities": "instance adapter capabilities; `companyId` is not read",
  "GET /api/heartbeat-runs/{runId}/issues": "answers `200 []` for a foreign or missing run alike, by design (activity.ts)",
  "POST /api/board-api-keys": "creates the caller's own board key; reads no id from the body",
  "POST /api/cli-auth/challenges": "anyone may open a CLI login challenge; `requestedCompanyId` is a hint resolved against the approving person's own memberships (board-auth.ts)",
  "POST /api/invites/{inviteId}/revoke": "per-client rate limit answers 429 before the lookup; takes an invite id, not a host id",
  "POST /api/invites/{token}/accept": "per-client rate limit answers 429 before the lookup; takes an invite token, not a host id",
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
  "POST /api/companies/{companyId}/skill-sources/preview": () => ({ repositoryUrl: "https://github.com/mx/mx",
    commitSha: "0".repeat(40), skillPath: "SKILL.md", filePath: "SKILL.md" }),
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

const ID_SEGMENTS: Record<string, string> = {
  issues: "issue", agents: "agent", projects: "project", approvals: "approval", goals: "goal",
  secrets: "secret", "heartbeat-runs": "run", companies: "company", comments: "comment",
};

function fillPath(operationPath: string, ids: Record<string, string>, unmapped: string, values: Record<string, string> = {}) {
  let takesHostId = false;
  const segments = operationPath.split("/");
  const filled = segments.map((segment, index) => {
    const param = /^\{(.+)\}$/.exec(segment)?.[1];
    if (!param) return segment;
    const entity = param === "id" ? ID_SEGMENTS[segments[index - 1] ?? ""] : param.endsWith("Id") ? param.slice(0, -2) : undefined;
    const value = values[param] ?? (entity ? ids[entity] : undefined);
    if (value && !values[param]) takesHostId = true;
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
  let partner: Awaited<ReturnType<typeof seedPartner>>;
  const report: Result[] = [];

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", `matrix-${randomUUID()}`);
    vi.stubEnv("PAPERCLIP_PARTNER_SHARED_PROJECTS", "on");
    server = await startRunnerApiTestServer({ humanSessions: true });
    ({ namespace } = await installPartnersPlugin(server.db));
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
      ...[...Object.keys(ALLOWED), ...Object.keys(BODY_FIXTURES), ...Object.keys(PATH_VALUES), ...Object.keys(SKIP_REFUSAL_TESTS)].filter((operation) => !allOperations.includes(operation)),
    ];
    expect(stale).toEqual([]);
  });

  it.each([...routesByFile.keys()])("%s: host routes refuse every partner credential and leak no marker", async (file) => {
    await expectCredentialsWork();
    const seed = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser });
    const before = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS, [namespace]);
    const unmapped = randomUUID();
    const operations = routesByFile.get(file)!.filter((operation) => !SKIP.some((row) => row.match.test(operation)));
    const calls = operations.flatMap((operation) => partner.credentials.map((credential) => ({ operation, credential })));
    const failures: string[] = [];

    const hostIdValues = Object.values(seed.hostIds);
    const defaultBody = Object.fromEntries(Object.entries(seed.hostIds).map(([k, v]) => [`${k}Id`, v]));
    /** The body for a mutating call: fixture, else the learned schema's body, else the default id body. */
    const bodyFor = async (operation: string): Promise<{ body: unknown; source: BodySource; error?: string }> => {
      if (BODY_FIXTURES[operation]) return { body: await BODY_FIXTURES[operation]!(seed.hostIds), source: "fixture" };
      const schema = learnedRouteSchemas.get(operation);
      if (!schema) return { body: defaultBody, source: "default" };
      const generated = await generateBody(schema, seed.hostIds);
      return generated.ok ? { body: generated.body, source: "schema" } : { body: defaultBody, source: "default", error: generated.error };
    };

    await pool(calls, CONCURRENCY, async ({ operation, credential }) => {
      const [method, operationPath] = operation.split(" ") as [string, string];
      const { path, takesHostId: pathTakesHostId } = fillPath(operationPath, seed.hostIds, unmapped, PATH_VALUES[operation]);
      const mutating = !["GET", "HEAD"].includes(method);
      let detail = "";
      const result: Result = { operation, credential: credential.name, status: "error", takesHostId: pathTakesHostId,
        bodySource: mutating ? "default" : "none" };
      const send = async (body: unknown) => {
        const response = await fetch(`${server.apiUrl}${path}?companyId=${seed.hostId}`, {
          method, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { ...credential.headers, [MATRIX_OPERATION_HEADER]: operation,
            ...(mutating ? { "content-type": "application/json" } : {}) },
          body: mutating ? JSON.stringify(body) : undefined,
        });
        return { status: response.status, text: await response.text() };
      };
      try {
        let chosen: Awaited<ReturnType<typeof bodyFor>> = mutating ? await bodyFor(operation) : { body: undefined, source: "none" };
        let response = await send(chosen.body);
        // The first call that reaches `validate(...)` teaches the schema; send again with a body built from it.
        if (mutating && chosen.source === "default" && VALIDATION.has(response.status) && learnedRouteSchemas.has(operation)) {
          chosen = await bodyFor(operation);
          if (chosen.source === "schema") response = await send(chosen.body);
        }
        if (chosen.error) failures.push(`${operation}: no body passes its schema (${chosen.error})`);
        result.bodySource = chosen.source;
        result.takesHostId = pathTakesHostId || (mutating && hostIdValues.some((id) => JSON.stringify(chosen.body ?? "").includes(id)));
        result.status = response.status;
        result.marker = seed.markers.find((marker) => response.text.includes(marker));
        detail = response.text.slice(0, 160);
      } catch (error) {
        result.status = (error as Error).name === "TimeoutError" ? "timeout" : "error";
      }
      report.push(result);
      const status = result.status;
      // A timeout or a dropped connection fails every route, including the exempt ones. A mutating call that
      // stops at validation fails too: its body must get past validation to prove anything.
      const statusOk = typeof status === "number" && (operation in ALLOWED || REFUSED.has(status)
        || (!result.takesHostId && !(mutating && VALIDATION.has(status))));
      if (!statusOk) failures.push(`${operation} as ${credential.name}: status ${status} (body: ${result.bodySource}) ${detail}`);
      if (result.marker) failures.push(`${operation} as ${credential.name}: response contains host marker ${result.marker}`);
    });

    await expectCredentialsWork();
    const after = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS, [namespace]);
    const changed = Object.keys({ ...before, ...after }).filter((table) => before[table] !== after[table])
      .map((table) => `${table}: ${before[table]} -> ${after[table]}`);
    expect({ failures: failures.sort(), changedHostTables: changed }).toEqual({ failures: [], changedHostTables: [] });
  }, FILE_TIMEOUT_MS);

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
    const before = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS, [namespace]);
    const paths = [`/api/chat-webhooks/${publicIds.slack}/slack`, `/api/chat-webhooks/agentmail/${publicIds.agentmail}`,
      `/api/voice-webhooks/${publicIds.speko}/events`, `/api/voice-webhooks/${publicIds.speko}/tools`];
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
    const after = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS, [namespace]);
    await settings.updateExperimental({ enableChatConnectors: previous });
    const changed = Object.keys({ ...before, ...after }).filter((table) => before[table] !== after[table]);
    expect({ answers, changed }).toEqual({ answers: [], changed: [] });
    await expectCredentialsWork();
  }, FILE_TIMEOUT_MS);

  it("every learned route schema accepts the body built from it (N10)", async () => {
    const ids = Object.fromEntries(["company", "issue", "project", "agent", "comment", "goal", "secret", "approval", "run", "share"]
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
