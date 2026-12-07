import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { instanceUserRoles } from "@paperclipai/db";
import { companyRowCounts, installPartnersPlugin, seedHost, seedPartner } from "./helpers/partner-share-matrix-seed.js";
import { recoveryPostgresSupport } from "./helpers/recovery-postgres.js";
import { loadActualRoutes } from "./helpers/route-inventory.js";
import { startRunnerApiTestServer } from "./helpers/runner-api-server.js";

/**
 * Cross-tenant matrix, part 1 (PAR-16430; plan PAR-16416 section 6, N6). Every route of the inventory is
 * called with host ids by four partner credentials through the real `createApp` and `actorMiddleware`.
 * (1) A route whose path or body takes a host id answers 401, 403 or 404, unless it is on ALLOWED (with a
 * reason) or, for a validation answer, on NEEDS_VALID_BODY. (2) No response contains a host marker.
 * The seed is rebuilt per route file and the host company's row counts must not change.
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

/** Routes that take a host id and may answer something other than 401/403/404, with the reason. */
const ALLOWED: Record<string, string> = {
  "GET /api/companies/{companyId}/environments": "instance environments; `companyId` is not read (assertCanReadInstanceEnvironments)",
  "GET /api/companies/{companyId}/environments/capabilities": "instance adapter capabilities; `companyId` is not read",
  "GET /api/heartbeat-runs/{runId}/issues": "answers `200 []` for a foreign or missing run alike, by design (activity.ts)",
  "POST /api/board-api-keys": "creates the caller's own board key; reads no id from the body",
  "POST /api/invites/{inviteId}/revoke": "per-client rate limit answers 429 before the lookup; takes an invite id, not a host id",
  "POST /api/invites/{token}/accept": "per-client rate limit answers 429 before the lookup; takes an invite token, not a host id",
};

/**
 * Mutating routes whose blind call stops at validation (400/422) before the company gate, so the matrix
 * proves nothing for them yet. Temporary: PAR-16449 gives each a valid body, empties the list and deletes it.
 */
const NEEDS_VALID_BODY = new Set<string>(JSON.parse(readFileSync(
  new URL("./fixtures/partner-share-matrix-needs-valid-body.json", import.meta.url), "utf8")) as string[]);

/**
 * Rows a refused call may add to the host company, with the reason: file-resources routes audit each
 * denied read in the host's activity log (`issue.file_resource_*_denied`, partner actor ids only).
 */
const ROW_COUNT_EXCLUSIONS: Record<string, string> = { activity_log: "action NOT LIKE '%\\_denied'" };

const ID_SEGMENTS: Record<string, string> = {
  issues: "issue", agents: "agent", projects: "project", approvals: "approval", goals: "goal",
  secrets: "secret", "heartbeat-runs": "run", companies: "company", comments: "comment",
};

function fillPath(operationPath: string, ids: Record<string, string>, unmapped: string) {
  let takesHostId = false;
  const segments = operationPath.split("/");
  const filled = segments.map((segment, index) => {
    const param = /^\{(.+)\}$/.exec(segment)?.[1];
    if (!param) return segment;
    const entity = param === "id" ? ID_SEGMENTS[segments[index - 1] ?? ""] : param.endsWith("Id") ? param.slice(0, -2) : undefined;
    const value = entity ? ids[entity] : undefined;
    if (value) takesHostId = true;
    return encodeURIComponent(value ?? unmapped);
  });
  return { path: filled.join("/"), takesHostId };
}

type Result = { operation: string; credential: string; status: number | "timeout" | "error"; marker?: string; takesHostId: boolean };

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

  it("every skip-list, allow-list and needs-body row matches an inventory route", () => {
    const stale = [
      ...SKIP.filter((row) => !allOperations.some((operation) => row.match.test(operation))).map((row) => String(row.match)),
      ...[...Object.keys(ALLOWED), ...NEEDS_VALID_BODY].filter((operation) => !allOperations.includes(operation)),
    ];
    expect(stale).toEqual([]);
  });

  it.each([...routesByFile.keys()])("%s: host routes refuse every partner credential and leak no marker", async (file) => {
    await expectCredentialsWork();
    const seed = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser });
    const before = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS);
    const unmapped = randomUUID();
    const operations = routesByFile.get(file)!.filter((operation) => !SKIP.some((row) => row.match.test(operation)));
    const calls = operations.flatMap((operation) => partner.credentials.map((credential) => ({ operation, credential })));
    const failures: string[] = [];

    await pool(calls, CONCURRENCY, async ({ operation, credential }) => {
      const [method, operationPath] = operation.split(" ") as [string, string];
      const { path, takesHostId: pathTakesHostId } = fillPath(operationPath, seed.hostIds, unmapped);
      const mutating = !["GET", "HEAD"].includes(method);
      const takesHostId = pathTakesHostId || mutating;
      const result: Result = { operation, credential: credential.name, status: "error", takesHostId };
      try {
        const response = await fetch(`${server.apiUrl}${path}?companyId=${seed.hostId}`, {
          method, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { ...credential.headers, ...(mutating ? { "content-type": "application/json" } : {}) },
          body: mutating ? JSON.stringify(Object.fromEntries(Object.entries(seed.hostIds).map(([k, v]) => [`${k}Id`, v]))) : undefined,
        });
        result.status = response.status;
        const text = await response.text();
        result.marker = seed.markers.find((marker) => text.includes(marker));
      } catch (error) {
        result.status = (error as Error).name === "TimeoutError" ? "timeout" : "error";
      }
      report.push(result);
      const status = result.status;
      // A timeout or a dropped connection fails every route, including the exempt ones.
      const statusOk = typeof status === "number" && (REFUSED.has(status) || !takesHostId || operation in ALLOWED
        || (NEEDS_VALID_BODY.has(operation) && (status === 400 || status === 422)));
      if (!statusOk) failures.push(`${operation} as ${credential.name}: status ${status}`);
      if (result.marker) failures.push(`${operation} as ${credential.name}: response contains host marker ${result.marker}`);
    });

    await expectCredentialsWork();
    const after = await companyRowCounts(server.db, seed.hostId, ROW_COUNT_EXCLUSIONS);
    const changed = Object.keys({ ...before, ...after }).filter((table) => before[table] !== after[table])
      .map((table) => `${table}: ${before[table]} -> ${after[table]}`);
    expect({ failures: failures.sort(), changedHostTables: changed }).toEqual({ failures: [], changedHostTables: [] });
  }, FILE_TIMEOUT_MS);
});
