import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runChildProcess } from "./server-utils.js";
import { buildSshSpawnTarget, createSshCommandManagedRuntimeRunner, runSshCommand } from "./ssh.js";

// A fake `ssh` on PATH logs its arguments, then runs the remote command with a
// local shell, so the real scripts and the real stdin are exercised.
const MARKER = "s3cret-marker";
const VALUE = [
  `-----BEGIN KEY----- ${MARKER}`,
  `quotes ' '' " \` and $HOME $(echo no) \${x}`,
  "  leading, trailing \\ and tab\t ",
  "",
  '{"json": "a\\nb", "é": "😀"}',
  "",
].join("\n");
const PROMPT = "first line\n  second \\ line\r\nno newline at end";
const PRINT = "process.stdout.write(JSON.stringify([process.env.SECRET, process.env.OTHER, require('fs').readFileSync(0, 'utf8')]))";

let root: string;
let argsLog: string;
let spec: Parameters<typeof buildSshSpawnTarget>[0]["spec"];

function fakeSsh(shell: string) {
  const file = path.join(root, "bin", "ssh");
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${argsLog}'\nfor last; do :; done\nexec ${shell} -c "$last"\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "ssh-env-stdin-"));
  argsLog = path.join(root, "args.log");
  for (const dir of ["bin", "home", "ws"]) mkdirSync(path.join(root, dir));
  // A profile must not win over the caller's env.
  writeFileSync(path.join(root, "home", ".profile"), "export SECRET=from-profile OTHER=from-profile\n");
  fakeSsh("sh");
  vi.stubEnv("PATH", `${path.join(root, "bin")}:${path.dirname(process.execPath)}:${process.env.PATH}`);
  vi.stubEnv("HOME", path.join(root, "home"));
  const ws = path.join(root, "ws");
  spec = {
    host: "fixture.invalid", port: 22, username: "u", remoteCwd: ws, remoteWorkspacePath: ws,
    privateKey: null, knownHosts: null, strictHostKeyChecking: true,
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const env = { SECRET: VALUE, OTHER: "" };
const loggedArgs = () => readFileSync(argsLog, "utf8");
const runAgent = (command: string, args: string[], stdin?: string) =>
  runChildProcess("ssh-env-stdin-run", command, args, {
    cwd: root, env, timeoutSec: 20, graceSec: 1, onLog: async () => {}, stdin,
    remoteExecution: spec,
  } as Parameters<typeof runChildProcess>[3]);

const nodeCommand = `'${process.execPath}' -e "${PRINT}"`;
const paths: Array<[string, (stdin?: string) => Promise<string>]> = [
  ["createSshCommandManagedRuntimeRunner", async (stdin) =>
    (await createSshCommandManagedRuntimeRunner({ spec }).execute({
      command: process.execPath, args: ["-e", PRINT], env, stdin, timeoutMs: 20_000,
    })).stdout],
  ["runSshCommand", async (stdin) => (await runSshCommand(spec, nodeCommand, { env, stdin, timeoutMs: 20_000 })).stdout],
  ["buildSshSpawnTarget through runChildProcess", async (stdin) =>
    (await runAgent(process.execPath, ["-e", PRINT], stdin)).stdout],
];

describe.each(paths)("%s", (_name, run) => {
  it.each([["with stdin", PROMPT], ["without stdin", undefined]])(
    "keeps env values out of the ssh arguments and delivers them intact %s", async (_label, stdin) => {
      expect(JSON.parse(await run(stdin))).toEqual([VALUE, "", stdin ?? ""]);
      expect(loggedArgs()).not.toContain(MARKER);
    });
});

describe("remote shells", () => {
  it.each(["dash", "bash --posix", "busybox sh"])("delivers the env and the input under %s", async (shell) => {
    const binary = shell.split(" ")[0]!;
    if (!["/bin", "/usr/bin"].some((dir) => existsSync(path.join(dir, binary)))) return;
    fakeSsh(shell);
    expect(JSON.parse((await runAgent(process.execPath, ["-e", PRINT], PROMPT)).stdout)).toEqual([VALUE, "", PROMPT]);
  });

  it("still runs when a profile made a name readonly, and reports the name only", async () => {
    writeFileSync(path.join(root, "home", ".profile"), "SECRET=x; readonly SECRET\n");
    fakeSsh("bash --posix");
    if (!existsSync("/bin/bash") && !existsSync("/usr/bin/bash")) return;
    const result = await runSshCommand(spec, "echo ran", { env });
    expect(result.stdout).toBe("ran\n");
    expect(result.stderr).toBe("paperclip: remote shell refused to set SECRET\n");
  });

  it("does not run the command when the env block is cut off", async () => {
    const target = await buildSshSpawnTarget({ spec, command: "echo", args: ["ran"], env });
    await target.cleanup();
    const { spawnSync } = await import("node:child_process");
    const result = spawnSync("sh", ["-c", target.args.at(-1)!], {
      input: target.stdinPrefix!.slice(0, -5), encoding: "utf8",
    });
    expect(result).toMatchObject({ status: 126, stdout: "", stderr: "paperclip: environment block incomplete\n" });
  });

  it("rejects a NUL byte by name", async () => {
    await expect(runSshCommand(spec, "true", { env: { SECRET: `${MARKER}\0` } }))
      .rejects.toThrow(/^SSH environment variable SECRET contains a NUL byte$/);
  });
});

it("decodes output whose multi-byte character is split between two chunks", async () => {
  const result = await runSshCommand(
    spec, "printf '\\303'; printf '\\303' >&2; sleep 0.3; printf '\\251'; printf '\\251' >&2", { env, timeoutMs: 20_000 },
  );
  expect(result).toMatchObject({ stdout: "é", stderr: "é" });
});

describe("failure errors", () => {
  const everything = (error: Error) =>
    [error.message, error.stack, JSON.stringify(error, Object.getOwnPropertyNames(error))].join("\n");

  it.each([["with env", { env }], ["without env", {}]])(
    "carry no ssh arguments but keep the fields callers read, %s", async (_label, options) => {
      const error = await runSshCommand(spec, `echo out; echo err >&2; : ${MARKER}; exit 7`, options)
        .then(() => { throw new Error("expected a failure"); }, (failure) => failure);
      expect(error).toMatchObject({ code: 7, signal: null, killed: false, stdout: "out\n", stderr: "err\n" });
      expect(error.message).toContain("err");
      expect(everything(error)).not.toContain(MARKER);
    });

  it("reports a timeout as killed without the arguments", async () => {
    const error = await runSshCommand(spec, `exec sleep 5 # ${MARKER}`, { timeoutMs: 300 }).catch((failure) => failure);
    expect(error.killed).toBe(true);
    expect(everything(error)).not.toContain(MARKER);
  });

  it.each([["with env", { env }], ["without env", {}]])("a missing ssh binary leaks nothing, %s", async (_label, options) => {
    vi.stubEnv("PATH", path.join(root, "home"));
    const error = await runSshCommand(spec, `: ${MARKER}`, options).catch((failure) => failure);
    expect(error.message).toContain("ENOENT");
    expect(everything(error)).not.toContain(MARKER);
  });

  it("the runner result carries no env value on failure", async () => {
    const result = await createSshCommandManagedRuntimeRunner({ spec }).execute({
      command: "sh", args: ["-c", "exit 3"], env,
    });
    expect(result.exitCode).toBe(3);
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });
});
