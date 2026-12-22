/**
 * PAR-21851: a killed run stops its orphaned gateway turn.
 *
 * Killing `hermes chat -Q` only detaches the client; the turn keeps running in
 * the Hermes gateway (reproduced on the host: the turn's `ping` kept running
 * and its admission stayed `started` after SIGTERM to the client). After a
 * timeout, a no-progress stop or a cancel the adapter now calls the gateway's
 * session.interrupt through `hermes --run-module cProfile <script>`.
 *
 * PAR-22827: the script must not travel on Hermes' stdin; the host's wrapper
 * drops it. The fake `hermes` below records the call or runs the Python script
 * against fake Hermes modules (gateway_runtime, gateway_client).
 */

import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { execute } from "./execute.js";
import {
  buildGatewayInterruptInvocation,
  interruptGatewayTurn,
  parseGatewayInterruptOutput,
} from "./gateway-interrupt.js";

const LINUX = process.platform === "linux";
const SESSION = `local-${"c1ea6b8b".repeat(8)}`;
const HAS_PYTHON = spawnSync("python3", ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)"]).status === 0;
let home: string;

beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "par21851-"));
});

afterEach(async () => {
  await fsp.rm(home, { recursive: true, force: true });
});

/**
 * `hermes chat ...`: session banner and init event, then `turn`.
 * `hermes --run-module <module>`: records argv, then `interrupt` (default: the
 * answer of a gateway that stopped the turn).
 */
async function fakeHermes(turn: string, interrupt = `echo 'PCINTERRUPT:{"status": "interrupted", "detail": "running"}'`) {
  const bin = path.join(home, "hermes");
  await fsp.writeFile(
    bin,
    `#!/usr/bin/env bash
if [ "$1" = "--run-module" ]; then
  printf '%s\\n' "$*" > "${home}/interrupt.args"
  ${interrupt}
  exit 0
fi
echo "Session: ${SESSION}" >&2
echo '{"type":"system","subtype":"init","session_id":"${SESSION}"}'
${turn}
`,
    { mode: 0o755 },
  );
  return bin;
}

/** What the host's `hermes-pc` does: run `hermes` as a background job, which gets /dev/null as stdin. */
async function backgroundingWrapper(target: string) {
  const bin = path.join(home, "hermes-pc");
  await fsp.writeFile(bin, `#!/usr/bin/env bash\n( exec "${target}" "$@" ) &\nwait $!\n`, { mode: 0o755 });
  return bin;
}

/** The launcher's `--run-module`, with the fake Hermes modules on sys.path. */
const runModule = (pyRoot: string) =>
  `exec python3 -c 'import runpy, sys; sys.path.insert(0, "${pyRoot}"); module = sys.argv[2]; del sys.argv[1:3]; runpy.run_module(module, run_name="__main__", alter_sys=True)' "$@"`;

function makeCtx(command: string, config: Record<string, unknown> = {}) {
  return {
    runId: `run-par21851-${Math.random().toString(36).slice(2)}`,
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command, timeoutSec: 60, graceSec: 1, postTurnExitGraceSec: 0, env: { HERMES_HOME: home }, ...config },
    context: { issueId: "issue-1", wakeReason: "manual", paperclipWake: null },
    onLog: vi.fn(async (_stream: string, _chunk: string) => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  };
}

const logsOf = (ctx: ReturnType<typeof makeCtx>) => ctx.onLog.mock.calls.map((call) => String(call[1])).join("");
const exists = (file: string) => fsp.access(file).then(() => true, () => false);

describe.skipIf(!LINUX)("a killed Hermes run interrupts its gateway turn (PAR-21851)", () => {
  it("timeout: calls session.interrupt for the run's session", async () => {
    const ctx = makeCtx(await fakeHermes(`echo '{"type":"tool_use","name":"terminal"}'; while true; do sleep 1; done`), {
      timeoutSec: 2,
      noProgressTimeoutSec: 0,
    });

    const result = await execute(ctx as never);

    expect(result.timedOut).toBe(true);
    expect((await fsp.readFile(path.join(home, "interrupt.args"), "utf8")).trim()).toMatch(
      new RegExp(`^--run-module cProfile -o /dev/null \\S+ ${SESSION} ${home}$`),
    );
    expect(logsOf(ctx)).toContain("Stopped the session's turn in the Hermes gateway (session.interrupt) (running)");
  }, 30_000);

  it("no-progress watchdog stop: calls session.interrupt too", async () => {
    const ctx = makeCtx(await fakeHermes("trap '' TERM; while true; do sleep 1; done"), { noProgressTimeoutSec: 2 });

    const result = await execute(ctx as never);

    expect(result.errorCode).toBe("no_progress");
    expect(await exists(path.join(home, "interrupt.args"))).toBe(true);
    expect(logsOf(ctx)).toContain("Stopped the session's turn in the Hermes gateway");
  }, 30_000);

  it("a client killed by a signal (cancel): calls session.interrupt too", async () => {
    const ctx = makeCtx(await fakeHermes(`echo '{"type":"tool_use","name":"terminal"}'; kill -TERM $$; sleep 5`), {
      noProgressTimeoutSec: 0,
    });

    const result = await execute(ctx as never);

    expect(result.timedOut).toBe(false);
    expect(result.signal).toBe("SIGTERM");
    expect(await exists(path.join(home, "interrupt.args"))).toBe(true);
    expect(logsOf(ctx)).toContain("Stopped the session's turn in the Hermes gateway");
  }, 30_000);

  it.skipIf(!HAS_PYTHON)("reaches the gateway through a wrapper that drops stdin (PAR-22827)", async () => {
    const root = await fakeHermesModules({ session_id: SESSION, running: true, execution_generation: 7, pending: [] });
    const command = await backgroundingWrapper(await fakeHermes(`while true; do sleep 1; done`, runModule(root)));
    const ctx = makeCtx(command, { timeoutSec: 2, noProgressTimeoutSec: 0 });

    await execute(ctx as never);

    expect(logsOf(ctx)).toContain("Stopped the session's turn in the Hermes gateway (session.interrupt) (running)");
    expect((await callsOf()).map(([method]) => method)).toEqual(["session.resume", "session.interrupt"]);
  }, 30_000);

  it("a failed interrupt is logged and changes nothing else", async () => {
    const ctx = makeCtx(
      await fakeHermes(`while true; do sleep 1; done`, `echo "Traceback: boom" >&2; exit 1`),
      { timeoutSec: 2, noProgressTimeoutSec: 0 },
    );

    const result = await execute(ctx as never);

    expect(result.timedOut).toBe(true);
    expect(result.errorCode).toBeUndefined();
    expect(logsOf(ctx)).toContain("Warning: could not stop the session's turn in the Hermes gateway: unavailable");
    expect(logsOf(ctx)).toContain("stderr: Traceback: boom");
  }, 30_000);

  it("a run that ends on its own does not call it", async () => {
    const ctx = makeCtx(
      await fakeHermes(`echo '{"type":"text","text":"Done."}'; echo '{"type":"result","session_id":"${SESSION}","exit_code":0,"text":"Done."}'`),
    );

    const result = await execute(ctx as never);

    expect(result.exitCode).toBe(0);
    expect(await exists(path.join(home, "interrupt.args"))).toBe(false);
  }, 30_000);
});

describe("interruptGatewayTurn", () => {
  it("never throws and skips a missing or odd session id", async () => {
    const run = vi.fn(async () => {
      throw new Error("spawn ENOENT");
    });
    const onLog = vi.fn(async () => undefined);
    expect(await interruptGatewayTurn({ hermesCmd: "hermes", sessionId: null, run, onLog })).toEqual({
      status: "skipped",
      detail: "no session id",
    });
    expect(await interruptGatewayTurn({ hermesCmd: "hermes", sessionId: "a b\"; rm", run, onLog })).toMatchObject({
      status: "skipped",
    });
    expect(run).not.toHaveBeenCalled();
    expect(await interruptGatewayTurn({ hermesCmd: "hermes", sessionId: SESSION, run, onLog })).toEqual({
      status: "error",
      detail: "spawn ENOENT",
    });
  });

  it("logs the tail of stdout and stderr when no marker is printed", async () => {
    const run = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: "first\n>>> \n", stderr: "now exiting\n" }));
    const outcome = await interruptGatewayTurn({
      hermesCmd: "hermes",
      sessionId: SESSION,
      run: run as never,
      onLog: async () => undefined,
    });
    expect(outcome).toEqual({ status: "unavailable", detail: "exit 0: stdout: first | >>>; stderr: now exiting" });
  });

  it("reads the marker line after REPL prompts", () => {
    expect(parseGatewayInterruptOutput('>>> PCINTERRUPT:{"status": "idle"}\n>>> ')).toEqual({ status: "idle" });
    expect(parseGatewayInterruptOutput(">>> \n")).toBeNull();
  });
});

/** Fake Hermes modules: a gateway holding one session; rpc calls are appended to calls.jsonl. */
async function fakeHermesModules(snapshot: Record<string, unknown>, attachableGateway = true) {
  const root = path.join(home, "py");
  await fsp.mkdir(path.join(root, "hermes_cli"), { recursive: true });
  await fsp.writeFile(path.join(root, "hermes_constants.py"), "import os\ndef get_hermes_home():\n    return os.environ.get('HERMES_HOME', '')\n");
  await fsp.writeFile(path.join(root, "hermes_cli", "__init__.py"), "");
  await fsp.writeFile(
    path.join(root, "hermes_cli", "gateway_runtime.py"),
    `class _Found:
    state = "ready" if ${attachableGateway ? "True" : "False"} else "absent"
    endpoint = "ep"
def gateway_profile_home(home):
    return home
def discover_gateway_endpoint(home):
    return _Found()
def attachable(found):
    return found.state == "ready"
`,
  );
  await fsp.writeFile(
    path.join(root, "hermes_cli", "gateway_client.py"),
    `import json, os
from contextlib import asynccontextmanager
SNAPSHOT = json.loads(${JSON.stringify(JSON.stringify(snapshot))})
class _Client:
    async def rpc(self, method, **params):
        with open(os.path.join(os.environ["HERMES_HOME"], "calls.jsonl"), "a") as f:
            f.write(json.dumps([method, params]) + "\\n")
        if method == "session.resume":
            return SNAPSHOT
        return {"execution_generation": params.get("execution_generation"), "execution_state": "running"}
@asynccontextmanager
async def connect_gateway(endpoint=None):
    assert endpoint == "ep"
    yield _Client()
`,
  );
  return root;
}

async function runScript(pyRoot: string) {
  const hermes = await fakeHermes("", runModule(pyRoot));
  const call = buildGatewayInterruptInvocation(hermes, SESSION, home);
  const result = spawnSync(call.command, call.args, {
    input: call.stdin,
    encoding: "utf8",
    env: { ...process.env, HERMES_HOME: "/elsewhere", TMPDIR: home },
    timeout: 20_000,
  });
  expect((await fsp.readdir(home)).filter((name) => name.startsWith("paperclip-hermes-interrupt-"))).toEqual([]);
  return parseGatewayInterruptOutput(result.stdout);
}

const callsOf = async () =>
  (await fsp.readFile(path.join(home, "calls.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as [string, Record<string, unknown>]);

describe.skipIf(!HAS_PYTHON)("the session.interrupt script", () => {
  it("interrupts a running turn with the session's execution generation, in the run's HERMES_HOME", async () => {
    const root = await fakeHermesModules({ session_id: SESSION, stored_session_id: SESSION, running: true, execution_generation: 7, pending: [] });

    expect(await runScript(root)).toEqual({ status: "interrupted", detail: "running" });
    expect(await callsOf()).toEqual([
      ["session.resume", { session_id: SESSION }],
      ["session.interrupt", { session_id: SESSION, execution_generation: 7 }],
    ]);
  });

  it("interrupts a started admission even when the snapshot is not marked running", async () => {
    const root = await fakeHermesModules({ session_id: SESSION, running: false, execution_generation: 2, pending: [{ status: "started" }] });

    expect((await runScript(root))?.status).toBe("interrupted");
    expect((await callsOf()).map(([method]) => method)).toEqual(["session.resume", "session.interrupt"]);
  });

  it("leaves an idle session alone", async () => {
    const root = await fakeHermesModules({ session_id: SESSION, running: false, execution_generation: 3, pending: [] });

    expect(await runScript(root)).toEqual({ status: "idle" });
    expect((await callsOf()).map(([method]) => method)).toEqual(["session.resume"]);
  });

  it("never starts a gateway", async () => {
    const root = await fakeHermesModules({ running: true }, false);

    expect(await runScript(root)).toEqual({ status: "no_gateway", detail: "absent" });
    expect(await callsOf()).toEqual([]);
  });
});
