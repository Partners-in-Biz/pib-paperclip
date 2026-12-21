/**
 * PAR-21790: Hermes runs that stall with no progress.
 *
 * (a) Sam PAR-20643 run a8133a23: the previous run timed out, but killing
 * `hermes chat -Q` only detaches the client, so its turn kept running in the
 * gateway and its background-process notices queued behind it. The resumed
 * prompt queued behind all of them and nothing ran for 60 min. The fake
 * Hermes below behaves like that gateway: resuming a session that still has
 * admissions prints the `Queued admission:` banner and never starts a turn.
 *
 * (b) Max on the Mac (badf5e7c, 60b23b0c): the turn started but the provider
 * never sent a chunk for 90 min. The no-progress watchdog ends such a run with
 * error_code=no_progress.
 *
 * Real child processes; the state.db is a minimal copy of Hermes' tables.
 */

import { DatabaseSync } from "node:sqlite";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { execute } from "./execute.js";

const LINUX = process.platform === "linux";
const OLD_SESSION = `local-${"0c27026e".repeat(8)}`;
const NEW_SESSION = `local-${"4ebba433".repeat(8)}`;
let home: string;

beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "par21790-"));
  const db = new DatabaseSync(path.join(home, "state.db"));
  db.exec(
    "CREATE TABLE sessions (id TEXT, parent_session_id TEXT, source TEXT, input_tokens REAL, output_tokens REAL, cache_read_tokens REAL, cache_write_tokens REAL, estimated_cost_usd REAL, actual_cost_usd REAL)",
  );
  db.exec(
    "CREATE TABLE session_admissions (seq INTEGER PRIMARY KEY AUTOINCREMENT, admission_id TEXT NOT NULL UNIQUE, principal_id TEXT NOT NULL, target_session_id TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT, generation INTEGER)",
  );
  db.prepare("INSERT INTO sessions (id, source, input_tokens, output_tokens) VALUES (?, 'tool', 10, 5)").run(OLD_SESSION);
  db.close();
});

afterEach(async () => {
  await fsp.rm(home, { recursive: true, force: true });
});

function addAdmission(status: string, principal: string, text: string) {
  const db = new DatabaseSync(path.join(home, "state.db"));
  db.prepare(
    "INSERT INTO session_admissions (admission_id, principal_id, target_session_id, payload_json, status) VALUES (?, ?, ?, ?, ?)",
  ).run(Math.random().toString(16).slice(2), principal, OLD_SESSION, JSON.stringify({ text }), status);
  db.close();
}

/**
 * Like `hermes chat -Q --format stream-json`. On --resume of a session whose
 * admissions are not terminal it does what the gateway does: prints the
 * pending queue and waits behind it (forever here). Otherwise it runs a turn.
 */
async function fakeHermes(turn: string) {
  const bin = path.join(home, "hermes");
  await fsp.writeFile(
    bin,
    `#!/usr/bin/env bash
# The gateway interrupt after a killed run (PAR-21851).
if [ "$1" = "--run-module" ]; then echo 'PCINTERRUPT:{"status": "interrupted"}'; exit 0; fi
resume=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--resume" ]; then resume="$2"; fi
  shift
done
if [ -n "$resume" ]; then
  busy=$(node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1]);console.log(db.prepare("SELECT COUNT(*) AS n FROM session_admissions WHERE target_session_id=? AND status IN (?, ?)").get(process.argv[2], "queued", "started").n)' "$HERMES_HOME/state.db" "$resume" 2>/dev/null)
  echo "Session: $resume" >&2
  echo '{"type":"system","subtype":"init","session_id":"'"$resume"'"}'
  if [ "\${busy:-0}" != "0" ]; then
    echo "Queued admission: 0ae24e34de0f4e31a1513f4016ebb7af (waiting to run): [IMPORTANT: Background process proc_a07c22578b2d exited (exit code 127). Comman…" >&2
    while true; do sleep 1; done
  fi
  sid="$resume"
else
  sid="${NEW_SESSION}"
  echo "Session: $sid" >&2
  echo '{"type":"system","subtype":"init","session_id":"'"$sid"'"}'
fi
${turn}
`,
    { mode: 0o755 },
  );
  return bin;
}

const WORKING_TURN = `
echo '{"type":"tool_use","name":"terminal"}'
echo '{"type":"tool_result","name":"terminal","output":"ok"}'
echo '{"type":"text","text":"Done."}'
echo '{"type":"result","session_id":"'"$sid"'","exit_code":0,"text":"Done."}'
`;

function makeCtx(command: string, config: Record<string, unknown> = {}, sessionId: string | null = OLD_SESSION) {
  return {
    runId: `run-par21790-${Math.random().toString(36).slice(2)}`,
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId, sessionParams: sessionId ? { sessionId } : null, sessionDisplayId: null, taskKey: null },
    config: { command, timeoutSec: 8, graceSec: 1, postTurnExitGraceSec: 0, env: { HERMES_HOME: home }, ...config },
    context: { issueId: "issue-1", wakeReason: "manual", paperclipWake: null },
    onLog: vi.fn(async (_stream: string, _chunk: string) => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  };
}

const logsOf = (ctx: ReturnType<typeof makeCtx>) => ctx.onLog.mock.calls.map((call) => String(call[1])).join("");

describe.skipIf(!LINUX)("hermes runs that stall with no progress (PAR-21790)", () => {
  it("(a) a resumed run is not held behind an earlier run's leftover turn and background-process notices", async () => {
    // The timed-out run's turn, still running, and its notices queued behind it.
    addAdmission("started", "uid:995", "You are \"Sam\" ...");
    addAdmission("queued", `automation:agent:claudesub:local:dm:${OLD_SESSION}`, "[IMPORTANT: Background process proc_a07c22578b2d exited (exit code 127).");
    addAdmission("queued", `automation:agent:claudesub:local:dm:${OLD_SESSION}`, "[IMPORTANT: Background process proc_8f889626d0f0 completed normally (exit code 0).");
    const ctx = makeCtx(await fakeHermes(WORKING_TURN), { noProgressTimeoutSec: 0 });

    const result = await execute(ctx as never);

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Done.");
    expect(result.sessionParams).toMatchObject({ sessionId: NEW_SESSION });
    const logs = logsOf(ctx);
    expect(logs).toContain(`Session ${OLD_SESSION} still has earlier work in the Hermes gateway (1 running, 2 queued, 0 lost)`);
    expect(logs).not.toContain("Queued admission");
  }, 30_000);

  it("(a) an idle session is still resumed", async () => {
    addAdmission("terminal", "uid:995", "done earlier");
    const ctx = makeCtx(await fakeHermes(WORKING_TURN));

    const result = await execute(ctx as never);

    expect(result.exitCode).toBe(0);
    expect(result.sessionParams).toMatchObject({ sessionId: OLD_SESSION });
    expect(logsOf(ctx)).toContain(`Resuming session: ${OLD_SESSION}`);
  }, 30_000);

  it("(b) a turn with no model or tool event is stopped early with error_code=no_progress", async () => {
    // Like the Mac: the session banner and init, then nothing (provider never answers).
    const ctx = makeCtx(await fakeHermes("trap '' TERM; while true; do sleep 1; done"), { noProgressTimeoutSec: 2, timeoutSec: 60 }, null);

    const started = Date.now();
    const result = await execute(ctx as never);

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.timedOut).toBe(false);
    expect(result.errorCode).toBe("no_progress");
    expect(result.errorMessage).toContain("no turn began within");
    expect(result.resultJson).toMatchObject({ noProgress: { phase: "no_turn", limitSec: 2, lastEvent: null } });
    expect(logsOf(ctx)).toContain("Stopped early instead of waiting for timeoutSec");
  }, 30_000);

  it("(b) a run that goes quiet after a tool call is stopped and names the last event", async () => {
    const ctx = makeCtx(
      await fakeHermes(`echo '{"type":"tool_use","name":"browser_exec"}'; while true; do sleep 1; done`),
      { noProgressTimeoutSec: 2, timeoutSec: 60 },
      null,
    );

    const result = await execute(ctx as never);

    expect(result.errorCode).toBe("no_progress");
    expect(result.resultJson).toMatchObject({ noProgress: { phase: "idle", lastEvent: "tool browser_exec" } });
    expect(result.errorMessage).toContain("last event: tool browser_exec");
  }, 30_000);

  it("(b) a run that keeps producing events is not stopped", async () => {
    const ctx = makeCtx(
      await fakeHermes(`for i in 1 2 3 4; do echo '{"type":"tool_use","name":"terminal"}'; sleep 1; done
${WORKING_TURN}`),
      { noProgressTimeoutSec: 2, timeoutSec: 60 },
      null,
    );

    const result = await execute(ctx as never);

    expect(result.errorCode).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Done.");
  }, 30_000);
});
