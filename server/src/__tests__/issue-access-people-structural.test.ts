import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findTaskTextWrites, scanTaskTextWrites } from "./helpers/task-text-writers.js";

/**
 * PAR-17366 structural spec (plan PAR-16697 rev 4, stage 1a; census PAR-17364
 * section 3): a write to a task's title, description, assignee or parent
 * happens only in a listed function. A person-action function must call a
 * people writer (addTaskPeople and its wrappers). A new write anywhere else
 * fails this test: add it to a listed function, or list it here with the
 * census reason it adds nobody.
 */

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Listed = { reason: string; peopleWriter: boolean };

const LISTED: Record<string, Listed> = {
  // Person actions (D3): each calls a people writer in the write's transaction.
  "services/issues.ts > issueService > create > persist": { reason: "F1 task create", peopleWriter: true },
  "services/issues.ts > issueService > update > runUpdate": { reason: "F2 update: assign, title, description, reopen, re-parent", peopleWriter: true },
  "services/issues.ts > issueService > checkout": { reason: "F3 a person's checkout is an assignment", peopleWriter: true },
  "services/issue-title.ts > setIssueTitle": { reason: "F16 title route", peopleWriter: true },
  "services/access.ts > accessService > archiveMember": { reason: "F18 member archive reassignment", peopleWriter: true },
  // No person added (census section 3 and 3a).
  "services/issues.ts > issueService > release": { reason: "F4 unassign adds nobody (D3)", peopleWriter: false },
  "services/issues.ts > issueService > adminForceRelease": { reason: "F4 unassign adds nobody (D3)", peopleWriter: false },
  "services/agent-deletion.ts > deleteAgentDependencies": { reason: "3a unassign to nobody", peopleWriter: false },
  "services/issues.ts > issueService > importIssues": {
    reason: "F20 company import: imported rows keep their authors; left to the backfill (census section 3)", peopleWriter: false,
  },
  // Opaque `.set(patch)` the scanner cannot read; the patch holds no task text (census 1a: `no`).
  "routes/issues.ts > issueRoutes": { reason: "low-trust promotion marks source trust only (census 3b, F15)", peopleWriter: false },
  "services/execution-workspaces.ts > executionWorkspaceService > applyPendingTaskWorkspaceSelection": { reason: "workspace columns", peopleWriter: false },
  "services/execution-workspaces.ts > executionWorkspaceService > releaseAncestorWorkspaceBindingAtAdmission": { reason: "workspace columns", peopleWriter: false },
  "services/execution-workspaces.ts > executionWorkspaceService > bindTaskWorkspace": { reason: "workspace columns", peopleWriter: false },
  "services/heartbeat/retries.ts > createHeartbeatRetries > scheduleBoundedRetryForRun": { reason: "retry and monitor columns", peopleWriter: false },
  "services/heartbeat/scheduling.ts > createHeartbeatScheduling > clearIssueMonitorAndRecover": { reason: "monitor columns", peopleWriter: false },
  "services/heartbeat/scheduling.ts > createHeartbeatScheduling > dispatchClaimedIssueMonitor": { reason: "monitor columns", peopleWriter: false },
  "services/native-runtime/paperclip-runner-tool-authority.ts > #setTaskMonitor": { reason: "monitor columns", peopleWriter: false },
  "services/public-mcp/canonical-host.fixture.ts > initialize": { reason: "test fixture host, not a product path", peopleWriter: false },
};

function violations(writes: ReturnType<typeof findTaskTextWrites>) {
  const out: string[] = [];
  for (const write of writes) {
    const key = `${write.file} > ${write.functionName}`;
    const listed = LISTED[key];
    if (!listed) {
      out.push(`${write.file}:${write.line} ${write.functionName} writes ${write.columns.join(", ")} outside the listed functions`);
    } else if (listed.peopleWriter && !write.callsPeopleWriter) {
      out.push(`${write.file}:${write.line} ${write.functionName} (${listed.reason}) no longer calls a people writer`);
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
