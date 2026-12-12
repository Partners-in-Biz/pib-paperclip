import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findInteractionAnswerWrites,
  findTaskTextWrites,
  scanInteractionAnswerWrites,
  scanTaskTextWrites,
} from "./helpers/task-text-writers.js";

/**
 * PAR-17366 structural spec (plan PAR-16697 rev 4, stage 1a; census PAR-17364
 * section 3): a write to a task's title, description, assignee or parent
 * happens only in a listed function. A person-action function must call a
 * people writer (addTaskPeople and its wrappers). A new write anywhere else
 * fails this test: add it to a listed function, or list it here with the
 * census reason it adds nobody.
 */

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * What a listed function may write:
 * - `people`: a person action; it must call a people writer.
 * - `opaque`: only the write the scanner cannot read (a `.set(patch)` variable,
 *   a spread, an insert). A literal title, description, assignee or parent
 *   write in the same function fails, so a big function such as `issueRoutes`
 *   cannot hide a new route handler's write.
 * - a column list: only a literal write of those columns.
 */
type Listed = { reason: string; writes: "people" | "opaque" | readonly string[] };

const LISTED: Record<string, Listed> = {
  // Person actions (D3): each calls a people writer in the write's transaction.
  "services/issues.ts > issueService > create > persist": { reason: "F1 task create", writes: "people" },
  "services/issues.ts > issueService > update > runUpdate": { reason: "F2 update: assign, title, description, reopen, re-parent", writes: "people" },
  "services/issues.ts > issueService > checkout": { reason: "F3 a person's checkout is an assignment", writes: "people" },
  "services/issue-title.ts > setIssueTitle": { reason: "F16 title route", writes: "people" },
  "services/access.ts > accessService > archiveMember": { reason: "F18 member archive reassignment", writes: "people" },
  // No person added (census section 3 and 3a).
  "services/issues.ts > issueService > release": { reason: "F4 unassign adds nobody (D3)", writes: ["assigneeAgentId"] },
  "services/issues.ts > issueService > adminForceRelease": { reason: "F4 unassign adds nobody (D3)", writes: "opaque" },
  "services/agent-deletion.ts > deleteAgentDependencies": { reason: "3a unassign to nobody", writes: ["assigneeAgentId"] },
  "services/issues.ts > issueService > importIssues": {
    reason: "F20 company import: imported rows keep their authors; left to the backfill (census section 3)", writes: "opaque",
  },
  // Opaque `.set(patch)` the scanner cannot read; the patch holds no task text (census 1a: `no`).
  "routes/issues.ts > issueRoutes": { reason: "low-trust promotion marks source trust only (census 3b, F15)", writes: "opaque" },
  "services/execution-workspaces.ts > executionWorkspaceService > applyPendingTaskWorkspaceSelection": { reason: "workspace columns", writes: "opaque" },
  "services/execution-workspaces.ts > executionWorkspaceService > releaseAncestorWorkspaceBindingAtAdmission": { reason: "workspace columns", writes: "opaque" },
  "services/execution-workspaces.ts > executionWorkspaceService > bindTaskWorkspace": { reason: "workspace columns", writes: "opaque" },
  "services/heartbeat/retries.ts > createHeartbeatRetries > scheduleBoundedRetryForRun": { reason: "retry and monitor columns", writes: "opaque" },
  "services/heartbeat/scheduling.ts > createHeartbeatScheduling > clearIssueMonitorAndRecover": { reason: "monitor columns", writes: "opaque" },
  "services/heartbeat/scheduling.ts > createHeartbeatScheduling > dispatchClaimedIssueMonitor": { reason: "monitor columns", writes: "opaque" },
  "services/native-runtime/paperclip-runner-tool-authority.ts > #setTaskMonitor": { reason: "monitor columns", writes: "opaque" },
  "services/public-mcp/canonical-host.fixture.ts > initialize": { reason: "test fixture host, not a product path", writes: "opaque" },
};

function violations(writes: ReturnType<typeof findTaskTextWrites>) {
  const out: string[] = [];
  for (const write of writes) {
    const key = `${write.file} > ${write.functionName}`;
    const listed = LISTED[key];
    const where = `${write.file}:${write.line} ${write.functionName}`;
    if (!listed) {
      out.push(`${where} writes ${write.columns.join(", ")} outside the listed functions`);
    } else if (listed.writes === "people") {
      if (!write.callsPeopleWriter) out.push(`${where} (${listed.reason}) no longer calls a people writer`);
    } else if (listed.writes === "opaque") {
      if (!write.opaque) out.push(`${where} writes ${write.columns.join(", ")}; it is listed for its opaque write only`);
    } else {
      const allowed = listed.writes;
      if (write.opaque || write.columns.some((column) => !allowed.includes(column))) {
        out.push(`${where} writes ${write.columns.join(", ")}; it is listed for ${allowed.join(", ")} only`);
      }
    }
  }
  return out;
}

describe("task text is written only in listed functions (PAR-16697 stage 1a structural spec)", () => {
  it("every title, description, assignee or parent write in server/src is in a listed function", () => {
    const writes = scanTaskTextWrites(SERVER_SRC);
    expect(writes.length).toBeGreaterThan(10);
    expect(violations(writes)).toEqual([]);
    // A listed function that no longer writes is stale: remove it from the list.
    const seen = new Set(writes.map((write) => `${write.file} > ${write.functionName}`));
    expect(Object.keys(LISTED).filter((key) => !seen.has(key))).toEqual([]);
  });

  it("a seeded violating write fails it", () => {
    const seeded = `
      import { issues as issueRows } from "@paperclipai/db";
      export async function sneakyRename(db: any, id: string) {
        await db.update(issueRows).set({ title: "Changed", updatedAt: new Date() }).where(id);
      }
      export async function opaquePatch(db: any, patch: object) {
        await db.update(issueRows).set(patch);
      }
      export async function statusOnly(db: any) {
        await db.update(issueRows).set({ status: "todo" });
      }
    `;
    expect(violations(findTaskTextWrites("services/seeded.ts", seeded))).toEqual([
      "services/seeded.ts:4 sneakyRename writes title outside the listed functions",
      "services/seeded.ts:7 opaquePatch writes assigneeAgentId, assigneeUserId, description, parentId, title outside the listed functions",
    ]);
  });

  it("each way to write one fails it: other receiver, insert, bulk insert, a second function in a listed file", () => {
    const seeded = `
      import { issues, issues as table } from "@paperclipai/db";
      export async function setIssueTitleTwin(trx: any) {
        await trx.update(table).set({ parentId: null });
      }
      export async function insertOne(client: any) {
        await client.insert(issues).values({ title: "x" });
      }
      export async function bulk(tx: any, rows: unknown[]) {
        await insertRowsInChunks(tx, table, rows);
      }
    `;
    expect(violations(findTaskTextWrites("services/issue-title.ts", seeded))).toEqual([
      "services/issue-title.ts:4 setIssueTitleTwin writes parentId outside the listed functions",
      "services/issue-title.ts:7 insertOne writes assigneeAgentId, assigneeUserId, description, parentId, title outside the listed functions",
      "services/issue-title.ts:10 bulk writes assigneeAgentId, assigneeUserId, description, parentId, title outside the listed functions",
    ]);
  });

  it("a literal write in a route handler inside the opaque-listed issueRoutes fails it", () => {
    const seeded = `
      import { issues } from "@paperclipai/db";
      export function issueRoutes(db: any, router: any) {
        router.post("/x", async () => {
          await db.update(issues).set({ title: "pwned", assigneeAgentId: "a" });
        });
        router.post("/promote", async (patch: object) => {
          await db.update(issues).set(patch);
        });
      }
    `;
    expect(violations(findTaskTextWrites("routes/issues.ts", seeded))).toEqual([
      "routes/issues.ts:5 issueRoutes writes assigneeAgentId, title; it is listed for its opaque write only",
    ]);
  });

  it("a column-listed function that writes another column or an opaque patch fails it", () => {
    const seeded = `
      import { issues } from "@paperclipai/db";
      export async function deleteAgentDependencies(tx: any, patch: object) {
        await tx.update(issues).set({ assigneeAgentId: null });
        await tx.update(issues).set({ assigneeAgentId: null, title: "Gone" });
        await tx.update(issues).set(patch);
      }
    `;
    expect(violations(findTaskTextWrites("services/agent-deletion.ts", seeded))).toEqual([
      "services/agent-deletion.ts:5 deleteAgentDependencies writes assigneeAgentId, title; it is listed for assigneeAgentId only",
      "services/agent-deletion.ts:6 deleteAgentDependencies writes assigneeAgentId, assigneeUserId, description, parentId, title; it is listed for assigneeAgentId only",
    ]);
  });

  it("a listed person action that drops its people writer fails it", () => {
    const seeded = `
      import { issues } from "@paperclipai/db";
      export async function setIssueTitle(tx: any, title: string) {
        await tx.update(issues).set({ title });
      }
    `;
    expect(violations(findTaskTextWrites("services/issue-title.ts", seeded))).toEqual([
      "services/issue-title.ts:4 setIssueTitle (F16 title route) no longer calls a people writer",
    ]);
  });
});

/**
 * F13: an interaction update that names `resolvedByUserId` pipes its rows into
 * `resolveTaskInteraction`, unless listed here with the census reason it is no
 * person's answer (or the person was added by the comment that caused it, F5).
 */
const NOT_AN_ANSWER: Record<string, string> = {
  "services/agent-conversations.ts > prepareConversationTurn": "chat message; its comment adds the person (F5)",
  "services/issue-thread-interactions.ts > supersedeOnboardingTaskQuestionsMovedToChat": "system: questions moved to chat",
  "services/issue-thread-interactions.ts > expireStaleRequestConfirmationTarget > expireInTransaction": "system expiry",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > cancelPendingForDeletedAddressee": "system cancel",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > sweepSupersededPendingRequestConfirmations": "system sweep",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > create": "agent's newer request supersedes its own (F12)",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > expireRequestConfirmationsSupersededByComment":
    "expiry by a comment; the comment adds its person (F5)",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > expireRequestConfirmationsSupersededByHistoricalComments":
    "expiry by existing comments; their authors were added when they wrote them (F5)",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > expireStaleRequestConfirmationsForIssueDocument":
    "expiry by a document write; the write adds its person (F8)",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > expirePendingInteractionsForTerminalIssue": "system expiry on a closed task",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > withdrawInteraction": "author withdraws (F14, agent write)",
  "services/issue-thread-interactions.ts > issueThreadInteractionService > cancelQuestions": "author cancels (F14, agent write)",
  "services/tool-gateway.ts > createToolGatewayService > reflectToolActionInteractionLifecycle": "system projection of a tool action's state",
};

function answerViolations(writes: ReturnType<typeof findInteractionAnswerWrites>) {
  return writes
    .filter((write) => !write.funnelled && !NOT_AN_ANSWER[`${write.file} > ${write.functionName}`])
    .map((write) => `${write.file}:${write.line} ${write.functionName} answers an interaction without resolveTaskInteraction`);
}

describe("interaction answers go through resolveTaskInteraction (census F13)", () => {
  it("every interaction answer in server/src is funnelled or listed", () => {
    const writes = scanInteractionAnswerWrites(SERVER_SRC);
    expect(writes.filter((write) => write.funnelled).length).toBeGreaterThanOrEqual(13);
    expect(answerViolations(writes)).toEqual([]);
    const seen = new Set(writes.map((write) => `${write.file} > ${write.functionName}`));
    expect(Object.keys(NOT_AN_ANSWER).filter((key) => !seen.has(key))).toEqual([]);
  });

  it("a seeded answer outside the funnel fails it, under any receiver or table alias", () => {
    const seeded = `
      import { issueThreadInteractions as answers } from "@paperclipai/db";
      export async function quietAnswer(trx: any, userId: string) {
        await trx.update(answers).set({ status: "accepted", resolvedByUserId: userId }).where(1);
      }
      export async function opaqueAnswer(db: any, patch: object) {
        await db.update(answers).set(patch).returning();
      }
      export async function funnelled(tx: any, userId: string) {
        await tx.update(answers).set({ resolvedByUserId: userId }).returning().then((rows: any) => resolveTaskInteraction(tx, rows));
      }
    `;
    expect(answerViolations(findInteractionAnswerWrites("services/seeded.ts", seeded))).toEqual([
      "services/seeded.ts:4 quietAnswer answers an interaction without resolveTaskInteraction",
      "services/seeded.ts:7 opaqueAnswer answers an interaction without resolveTaskInteraction",
    ]);
  });
});
