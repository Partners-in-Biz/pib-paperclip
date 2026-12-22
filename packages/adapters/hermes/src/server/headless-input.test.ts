import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execute } from "./execute.js";
import { applyHeadlessEnv, detectInputRequired, stripInteractiveToolsets } from "./headless-input.js";

const DETACH_LINE = "Input required; detached without cancelling. Resume this session interactively.";

describe("headless-input", () => {
  it("strips clarify from explicit toolsets", () => {
    expect(stripInteractiveToolsets("terminal, clarify,file")).toBe("terminal,file");
    expect(stripInteractiveToolsets("clarify")).toBeUndefined();
    expect(stripInteractiveToolsets(undefined)).toBeUndefined();
  });

  it("marks single-query unless operator set it", () => {
    const a: Record<string, string> = {};
    applyHeadlessEnv(a);
    expect(a.HERMES_SINGLE_QUERY_SESSION).toBe("1");
    const b: Record<string, string> = { HERMES_SINGLE_QUERY_SESSION: "0" };
    applyHeadlessEnv(b);
    expect(b.HERMES_SINGLE_QUERY_SESSION).toBe("0");
  });

  it("detects the detach line and returns an actionable message", () => {
    expect(detectInputRequired(`session_id: abc\n${DETACH_LINE}\r\n`, 3)).toMatch(/clarify/);
    expect(detectInputRequired("ok", 3)).toBeNull();
  });

  it("needs exit code 3 and the diagnostic as a whole line", () => {
    for (const exitCode of [0, 1, null]) expect(detectInputRequired(`${DETACH_LINE}\n`, exitCode)).toBeNull();
    expect(detectInputRequired(`PAR-13559 Hermes: ${DETACH_LINE}\n`, 3)).toBeNull();
  });
});

// PAR-22836: stdout carries tool output and the agent's reply, which can quote the line.
describe.skipIf(process.platform === "win32")("headless-input in execute", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
  });

  async function run(out: { stdout?: object; stderr?: string; exitCode: number }) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "hermes-headless-"));
    dirs.push(dir);
    const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
    const command = path.join(dir, "hermes");
    await fsp.writeFile(
      command,
      [
        "#!/usr/bin/env bash",
        out.stdout ? `echo ${quote(JSON.stringify(out.stdout))}` : "",
        out.stderr ? `echo ${quote(out.stderr)} >&2` : "",
        `exit ${out.exitCode}`,
      ].join("\n"),
      { mode: 0o755 },
    );
    return execute({
      runId: `run-${path.basename(dir)}`,
      agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command, timeoutSec: 30, graceSec: 1, env: { HERMES_HOME: dir } },
      context: { issueId: "issue-1", wakeReason: "manual", paperclipWake: null },
      onLog: vi.fn(async () => undefined),
      onMeta: vi.fn(async () => undefined),
      onSpawn: vi.fn(async () => undefined),
    } as never);
  }

  const toolResult = { type: "tool_result", tool_use_id: "t1", content: DETACH_LINE };
  const reply = { type: "assistant", message: { content: [{ type: "text", text: DETACH_LINE }] } };

  it.each([
    ["a tool_result on stdout", { stdout: toolResult, exitCode: 0 }],
    ["the agent's reply on stdout", { stdout: reply, exitCode: 0 }],
    ["stderr of a run that exits 0", { stderr: DETACH_LINE, exitCode: 0 }],
    ["a tool_result of a run that exits 3", { stdout: toolResult, exitCode: 3 }],
  ])("does not fail on the line in %s", async (_where, out) => {
    const result = await run(out);
    expect(result.exitCode).toBe(out.exitCode);
    expect(result.errorCode).not.toBe("hermes_input_required");
  });

  it("fails a real detach", async () => {
    const result = await run({ stderr: DETACH_LINE, exitCode: 3 });
    expect(result.errorCode).toBe("hermes_input_required");
  });
});
