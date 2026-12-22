/**
 * PAR-21851: stop the gateway turn a killed run leaves behind.
 *
 * `hermes chat -Q` is a thin client of the Hermes gateway. Killing it (timeout,
 * no-progress watchdog, cancel) only detaches the client: the turn keeps running
 * in the gateway, with its tools and their child processes. The gateway's own
 * Stop is the `session.interrupt` RPC; Hermes has no CLI verb for it, so this
 * runs a short Python script through Hermes' own interpreter that attaches to
 * the running gateway (never starts one), reads the session and interrupts its
 * running turn. Best effort: every failure is logged and never fails the run.
 *
 * PAR-22827: the script must not travel on Hermes' stdin. The host's `hermes`
 * wrapper (`hermes-pc`, local and ssh) starts the real binary as a background
 * job, and a non-interactive shell gives that job /dev/null as stdin. So `sh`
 * writes the script to a private temp file and Hermes runs it by path
 * (`hermes --run-module cProfile`; `--run-module` takes no script of its own).
 */

import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

export type GatewayInterruptRun = (
  command: string,
  args: string[],
  options: { stdin: string; timeoutSec: number },
) => Promise<RunProcessResult>;

export interface GatewayInterruptOutcome {
  /** interrupted | idle (no turn running) | no_gateway | error | unavailable (no answer from the script) | skipped */
  status: string;
  detail?: string;
}

const MARK = "PCINTERRUPT:";
// Same shape as session-metering.ts: gateway ids are `local-<sha256 hex>`.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;
export const GATEWAY_INTERRUPT_TIMEOUT_SEC = 30;

/**
 * argv[1] = session id, argv[2] = HERMES_HOME of the run ("" = Hermes' default).
 * Prints exactly one `PCINTERRUPT:{json}` line.
 */
export const GATEWAY_INTERRUPT_SCRIPT = `
import asyncio, json, os, sys
def _pc_out(**fields):
    print(${JSON.stringify(MARK)} + json.dumps(fields), flush=True)
async def _pc_interrupt(sid):
    from hermes_constants import get_hermes_home
    from hermes_cli.gateway_runtime import attachable, discover_gateway_endpoint, gateway_profile_home
    from hermes_cli.gateway_client import connect_gateway
    found = await asyncio.to_thread(discover_gateway_endpoint, gateway_profile_home(get_hermes_home()))
    if not attachable(found):
        return _pc_out(status="no_gateway", detail=str(getattr(found, "state", "") or ""))
    async with connect_gateway(endpoint=found.endpoint) as client:
        snap = await client.rpc("session.resume", session_id=sid)
        target = snap.get("session_id") or snap.get("stored_session_id") or sid
        busy = [row for row in (snap.get("pending") or []) if isinstance(row, dict) and row.get("status") == "started"]
        if not snap.get("running") and not busy:
            return _pc_out(status="idle")
        handle = await client.rpc("session.interrupt", session_id=target,
                                  execution_generation=snap.get("execution_generation", 0))
        state = handle.get("execution_state") if isinstance(handle, dict) else None
        _pc_out(status="interrupted", detail=str(state or ""))
try:
    if len(sys.argv) > 2 and sys.argv[2]:
        os.environ["HERMES_HOME"] = sys.argv[2]
    asyncio.run(asyncio.wait_for(_pc_interrupt(sys.argv[1]), ${GATEWAY_INTERRUPT_TIMEOUT_SEC - 10}))
except BaseException as exc:
    _pc_out(status="error", detail=(type(exc).__name__ + ": " + str(exc))[:200])
`;

/** $1 = hermes, $2 = session id, $3 = HERMES_HOME; the script arrives on sh's stdin. */
const RUN_SCRIPT_FILE = [
  "umask 077",
  'd=$(mktemp -d "${TMPDIR:-/tmp}/paperclip-hermes-interrupt-XXXXXX") || exit 1',
  `trap 'rm -rf "$d"' EXIT`,
  "trap 'exit 143' HUP INT TERM",
  'cat > "$d/interrupt.py" || exit 1',
  '"$1" --run-module cProfile -o /dev/null "$d/interrupt.py" "$2" "$3"',
].join("\n");

export function buildGatewayInterruptInvocation(
  hermesCmd: string,
  sessionId: string,
  hermesHome: string | undefined,
): { command: string; args: string[]; stdin: string } {
  return {
    command: "sh",
    args: ["-c", RUN_SCRIPT_FILE, "sh", hermesCmd, sessionId, hermesHome ?? ""],
    stdin: GATEWAY_INTERRUPT_SCRIPT,
  };
}

/** The last few non-empty lines of an output stream, on one line. */
function tail(output: string): string {
  return (output || "").trim().split(/\r?\n/).slice(-3).join(" | ").slice(-200);
}

export function parseGatewayInterruptOutput(stdout: string): GatewayInterruptOutcome | null {
  const at = stdout.lastIndexOf(MARK);
  if (at < 0) return null;
  const line = stdout.slice(at + MARK.length).split(/\r?\n/, 1)[0];
  try {
    const parsed = JSON.parse(line) as { status?: unknown; detail?: unknown };
    if (typeof parsed.status !== "string") return null;
    return {
      status: parsed.status,
      ...(typeof parsed.detail === "string" && parsed.detail ? { detail: parsed.detail } : {}),
    };
  } catch {
    return null;
  }
}

/** Interrupt the session's running gateway turn. Never throws. */
export async function interruptGatewayTurn(input: {
  hermesCmd: string;
  sessionId: string | null | undefined;
  hermesHome?: string;
  run: GatewayInterruptRun;
  onLog: (line: string) => Promise<void>;
}): Promise<GatewayInterruptOutcome> {
  const { sessionId } = input;
  const log = async (line: string) => {
    try {
      await input.onLog(line);
    } catch {
      // logging is best effort too
    }
  };
  if (!sessionId || !SESSION_ID.test(sessionId)) {
    return { status: "skipped", detail: "no session id" };
  }
  let outcome: GatewayInterruptOutcome;
  try {
    const call = buildGatewayInterruptInvocation(input.hermesCmd, sessionId, input.hermesHome);
    const result = await input.run(call.command, call.args, {
      stdin: call.stdin,
      timeoutSec: GATEWAY_INTERRUPT_TIMEOUT_SEC,
    });
    outcome = parseGatewayInterruptOutput(result.stdout || "") ?? {
      status: "unavailable",
      detail: result.timedOut
        ? `no answer within ${GATEWAY_INTERRUPT_TIMEOUT_SEC}s`
        : `exit ${result.exitCode ?? result.signal ?? "?"}: stdout: ${tail(result.stdout)}; stderr: ${tail(result.stderr)}`,
    };
  } catch (err) {
    outcome = { status: "error", detail: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) };
  }
  const detail = outcome.detail ? ` (${outcome.detail})` : "";
  const text =
    outcome.status === "interrupted"
      ? `[hermes] Stopped the session's turn in the Hermes gateway (session.interrupt)${detail}.\n`
      : outcome.status === "idle"
        ? `[hermes] The session had no turn running in the Hermes gateway any more; nothing to stop.\n`
        : `[hermes] Warning: could not stop the session's turn in the Hermes gateway: ${outcome.status}${detail}. It may keep running until it ends.\n`;
  await log(text);
  return outcome;
}
