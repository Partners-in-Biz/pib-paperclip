import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { voiceCredentialPromptLine } from "./credential-file.js";
import { VoiceInstructionsError } from "./session-instructions.js";
import {
  buildVoiceServiceEnv,
  createVoiceSessionHost,
  sweepLeftovers,
  voiceHostFingerprint,
  type VoiceHostKey,
  type VoiceSessionHost,
} from "./session-host.js";

// Every test starts real node processes; on a loaded host the 5 s / 10 s defaults are too tight.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-hermes.mjs");
// Values a cold run has in its env; none may reach the service or the warm process.
const RUN_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: os.homedir(),
  PAPERCLIP_API_KEY: "run-token-secret",
  PAPERCLIP_RUN_ID: "run-1",
  PAPERCLIP_AGENT_ID: "agent-1",
  PAPERCLIP_AGENT_PRIVATE_KEY: "identity-key",
  PAPERCLIP_AGENT_KEY_ID: "identity-key-id",
  PAPERCLIP_RUN_SCRATCH_DIR: "/scratch/run-1",
  PAPERCLIP_TMPDIR: "/scratch/run-1",
  TMPDIR: "/scratch/run-1",
  GITHUB_TOKEN: "ghp_secret",
};
const INSTRUCTIONS = "You are Leo. INSTRUCTION-MARKER-7731.";
// The voice profile's route (PAR-15552); the fixture home's default model is another one.
const ROUTE = { model: "claude-sonnet-5-5", provider: "anthropic", reasoning: "none", maxTurns: 6 };

let root: string;
let home: string;
let command: string;
let hosts: VoiceSessionHost[];
let logs: string[];

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}

type Report = { pid?: number; env?: Record<string, string>; ppid?: number; argv?: string[] };

function reports(prefix: string): Array<{ pid: number; data: Report }> {
  return fs
    .readdirSync(home)
    .filter((n) => n.startsWith(`${prefix}-`))
    .map((n) => ({ pid: Number(n.slice(prefix.length + 1, -5)), data: JSON.parse(fs.readFileSync(path.join(home, n), "utf8")) }));
}

function childOf(mode: "acp" | "gateway", pid: number | undefined): number {
  return JSON.parse(fs.readFileSync(path.join(home, `child-${mode}-${pid}.json`), "utf8")).pid;
}

/** Open loopback listeners of this test process (a leaked bridge shows up here). */
function openServers(): number {
  return process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
}

function records(): string[] {
  const dir = path.join(root, "state");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith("proc-")) : [];
}

function credentialFiles(): string[] {
  const dir = path.join(root, "state");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith("cred-")) : [];
}

function readStartTicks(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** Identity of a process that has exited. */
async function deadProcess(): Promise<{ pid: number; startTicks: string | null }> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 200)"], { stdio: "ignore" });
  await until(() => readStartTicks(child.pid!) !== null);
  const identity = { pid: child.pid!, startTicks: readStartTicks(child.pid!) };
  await new Promise((r) => child.once("exit", r));
  return identity;
}

function setOwner(file: string, owner: { pid: number; startTicks: string | null }) {
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...record, owner }));
}

function fake(config: Record<string, unknown>) {
  fs.writeFileSync(path.join(home, "fake.json"), JSON.stringify(config));
}

function newHost(extra: Partial<Parameters<typeof createVoiceSessionHost>[0]> = {}) {
  const host = createVoiceSessionHost({
    stateDir: path.join(root, "state"),
    upstreamUrl: "http://127.0.0.1:9",
    baseEnv: RUN_ENV,
    cancelGraceMs: 300,
    log: (l) => logs.push(l),
    ...extra,
  });
  hosts.push(host);
  return host;
}

const key = (over: Partial<VoiceHostKey> = {}): VoiceHostKey => ({ companyId: "c1", agentId: "a1", chatId: "chat-1", personUserId: "u1", ...over });
const input = (k: VoiceHostKey, fingerprint = "f1") => ({ key: k, command, hermesHome: home, cwd: root, fingerprint });

async function warm(host: VoiceSessionHost, k: VoiceHostKey, fingerprint = "f1") {
  const result = await host.acquire(input(k, fingerprint));
  if (result.kind !== "warm") throw new Error(`expected warm, got ${result.reason}`);
  // A prompt needs a session opened with the instructions; the tests prompt session "s".
  await result.process.loadSession("s", root, INSTRUCTIONS, ROUTE);
  return result.process;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-host-"));
  home = path.join(root, "hermes-home");
  fs.mkdirSync(home);
  command = path.join(root, "hermes.mjs");
  fs.writeFileSync(command, `#!${process.execPath}\n${fs.readFileSync(FIXTURE, "utf8")}`, { mode: 0o755 });
  hosts = [];
  logs = [];
});

/** Pids of fake hermes processes of this test (their command line holds the test's temp dir). */
function fakePids(): number[] {
  const pids: number[] = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (fs.readFileSync(`/proc/${name}/cmdline`, "utf8").includes(command)) pids.push(Number(name));
    } catch {
      // Gone meanwhile.
    }
  }
  return pids;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(hosts.map((h) => h.close()));
  // The host never stops a service it started (it idle-exits); stop this test's fakes here.
  for (const pid of fakePids()) process.kill(pid, "SIGTERM");
  // Kill any fake service or child a failed test left behind.
  for (const r of [...reports("child-acp"), ...reports("child-gateway"), ...reports("env-gateway"), ...reports("env-acp")]) {
    for (const pid of [r.pid, r.data.pid]) if (pid && alive(pid)) process.kill(pid, "SIGKILL");
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("voice session host: keys and limits", () => {
  it("keeps one process per (company, agent, chat): two chats of one agent never share one", async () => {
    const host = newHost({ limits: { host: 3, company: 3, person: 3 } });
    const a = await warm(host, key({ chatId: "chat-1" }));
    const b = await warm(host, key({ chatId: "chat-2" }));
    const again = await warm(host, key({ chatId: "chat-1" }));
    expect(a.pid).not.toBe(b.pid);
    expect(again.pid).toBe(a.pid);
    expect(a.bridge.token).not.toBe(b.bridge.token);
    expect(host.size()).toBe(2);
  });

  it("refuses over 3 on the host, 2 per company and 1 per person, starting nothing", async () => {
    const host = newHost();
    await warm(host, key({ chatId: "c1-p1", personUserId: "p1" }));
    expect(await host.acquire(input(key({ chatId: "c1-p1-b", personUserId: "p1" })))).toEqual({ kind: "cold", reason: "limit_person" });
    await warm(host, key({ chatId: "c1-p2", personUserId: "p2" }));
    expect(await host.acquire(input(key({ chatId: "c1-p3", personUserId: "p3" })))).toEqual({ kind: "cold", reason: "limit_company" });
    await warm(host, key({ companyId: "c2", chatId: "c2-p4", personUserId: "p4" }));
    expect(await host.acquire(input(key({ companyId: "c3", chatId: "c3-p5", personUserId: "p5" })))).toEqual({ kind: "cold", reason: "limit_host" });
    await host.stopWhere({ companyId: "c2" }, "idle");
    // The same person in another company is still one person.
    expect(await host.acquire(input(key({ companyId: "c3", chatId: "c3-p1", personUserId: "p1" })))).toEqual({ kind: "cold", reason: "limit_person" });
    expect(host.size()).toBe(2);
    expect(reports("env-acp")).toHaveLength(3);
  });

  it("counts a process that is still starting against the limits", async () => {
    const host = newHost();
    const [first, second] = await Promise.all([
      host.acquire(input(key({ chatId: "x" }))),
      host.acquire(input(key({ chatId: "y" }))),
    ]);
    expect([first.kind, second.kind].sort()).toEqual(["cold", "warm"]);
    expect(reports("env-acp")).toHaveLength(1);
  });
});

describe("voice session host: background service", () => {
  it("starts the service itself with a fixed env that holds no run, agent or secret value", async () => {
    const host = newHost();
    const proc = await warm(host, key());
    await until(() => reports("env-gateway").length === 1);
    const [service] = reports("env-gateway");
    expect(service.data.argv).toEqual(["gateway", "run", "--quiet", "--idle-exit"]);
    expect(service.data.ppid).toBe(process.pid); // started by the host, not by an agent's process
    expect(service.data.ppid).not.toBe(proc.pid);
    const expected = { PATH: RUN_ENV.PATH, HOME: RUN_ENV.HOME, HERMES_HOME: home, LANG: "C.UTF-8" };
    expect(service.data.env).toEqual(expected);
    const [acp] = reports("env-acp");
    // HERMES_YOLO_MODE: the session saves the cold path's `--yolo` launch (PAR-15552); never on the service.
    expect(acp.data.env).toEqual({ ...expected, HERMES_YOLO_MODE: "1" });
    for (const secret of ["run-token-secret", "run-1", "agent-1", "identity-key", "ghp_secret", "/scratch/run-1"]) {
      expect(JSON.stringify([service.data.env, acp.data.env])).not.toContain(secret);
    }
    expect(buildVoiceServiceEnv(home, RUN_ENV)).toEqual(expected);
  });

  it("starts one service per Hermes home and never stops it: not with the last process, not on close", async () => {
    const host = newHost({ limits: { host: 3, company: 3, person: 3 } });
    await warm(host, key({ chatId: "x" }));
    await warm(host, key({ chatId: "y" }));
    await until(() => reports("child-gateway").length === 1);
    const services = reports("env-gateway");
    expect(services).toHaveLength(1);
    const servicePid = services[0].pid;
    const serviceChild = childOf("gateway", servicePid);
    await host.stopWhere({ companyId: "c1", chatId: "x" }, "idle");
    await host.stopWhere({ companyId: "c1", chatId: "y" }, "idle");
    await host.close();
    await new Promise((r) => setTimeout(r, 500));
    // Other agents' cold runs may use it; it ends itself through --idle-exit.
    expect(alive(servicePid)).toBe(true);
    expect(alive(serviceChild)).toBe(true);
  });

  it("starts a new service only when the one it started has exited", async () => {
    fake({ idleExitMs: 60_000 }); // the test ends the first service itself
    const host = newHost();
    await warm(host, key({ chatId: "x" }));
    await until(() => reports("env-gateway").length === 1);
    const first = reports("env-gateway")[0].pid;
    await host.stopAll("idle");
    await warm(host, key({ chatId: "y" }));
    await new Promise((r) => setTimeout(r, 300)); // room for a wrong second start to show up
    expect(reports("env-gateway")).toHaveLength(1); // the first still runs: no second start
    process.kill(first, "SIGKILL"); // stands for its idle exit
    await until(() => logs.some((l) => l.includes(`background service pid=${first} exited`)));
    await host.stopAll("idle");
    await warm(host, key({ chatId: "z" }));
    await until(() => reports("env-gateway").length === 2);
  });

  it("attaches when a service already owns the home", async () => {
    fs.writeFileSync(path.join(home, "owner"), "");
    const host = newHost();
    const proc = await warm(host, key());
    await until(() => logs.some((l) => /background service pid=\d+ exited code=0/.test(l)));
    expect(proc.stopped).toBe(false);
    expect((await proc.prompt({ sessionId: "s", text: "hi" })).stopReason).toBe("end_turn");
  });

  it("refuses a relative Hermes home", () => {
    expect(() => buildVoiceServiceEnv("relative/home", RUN_ENV)).toThrow(/absolute/);
  });
});

describe("voice session host: stops", () => {
  it("stops after the idle time without a turn, child processes included", async () => {
    const host = newHost({ idleMs: 200 });
    const proc = await warm(host, key());
    const child = childOf("acp", proc.pid);
    await until(() => host.size() === 0);
    await until(() => !alive(proc.pid) && !alive(child));
    // The stop logs its reason at its end, after the bridge and the record are gone.
    await until(() => logs.some((l) => l.includes("reason=idle")));
  });

  it("does not stop for idleness while a turn runs, and re-arms after it", async () => {
    fake({ promptMs: 400 });
    const host = newHost({ idleMs: 150 });
    const proc = await warm(host, key());
    await proc.prompt({ sessionId: "s", text: "hi" });
    expect(proc.stopped).toBe(false);
    await until(() => proc.stopped);
  });

  it("switch-off stops every host of that company with its children; other companies keep theirs", async () => {
    const host = newHost();
    const a = await warm(host, key({ chatId: "x", personUserId: "p1" }));
    const b = await warm(host, key({ chatId: "y", personUserId: "p2" }));
    const other = await warm(host, key({ companyId: "c2", chatId: "z", personUserId: "p3" }));
    const children = [childOf("acp", a.pid), childOf("acp", b.pid)];
    expect(await host.stopWhere({ companyId: "c1" }, "switched_off")).toBe(2);
    await until(() => [a.pid, b.pid, ...children].every((pid) => !alive(pid as number)));
    expect(alive(other.pid)).toBe(true);
    expect(await host.stopAll("switched_off")).toBe(1);
    await until(() => !alive(other.pid));
  });

  it("agent pause stops only that agent's processes", async () => {
    const host = newHost();
    const paused = await warm(host, key({ agentId: "a1", chatId: "x", personUserId: "p1" }));
    const kept = await warm(host, key({ agentId: "a2", chatId: "y", personUserId: "p2" }));
    expect(await host.stopWhere({ companyId: "c1", agentId: "a1" }, "agent_paused")).toBe(1);
    await until(() => !alive(paused.pid));
    expect(alive(kept.pid)).toBe(true);
  });

  it("M4g: stopChat stops only that chat's process with its children, confirms the exit, and frees the slot", async () => {
    const host = newHost();
    const released = await warm(host, key({ chatId: "x", personUserId: "p1" }));
    const other = await warm(host, key({ chatId: "y", personUserId: "p2" }));
    const child = childOf("acp", released.pid);
    expect(await host.stopChat({ companyId: "c1", agentId: "a1", chatId: "x" }, "session_released")).toEqual({ stopped: 1, confirmed: true });
    // `confirmed` is the process's own exit (reaped by this server process): gone at once.
    expect(alive(released.pid)).toBe(false);
    expect(released.stopped).toBe(true);
    // Its child got the same group SIGKILL; once reparented it is reaped later, so wait for it.
    await until(() => !alive(child));
    expect(alive(other.pid)).toBe(true);
    // Nothing left for that chat: a second release stops nothing; a new acquire starts a new process.
    expect(await host.stopChat({ companyId: "c1", agentId: "a1", chatId: "x" }, "session_released")).toEqual({ stopped: 0, confirmed: true });
    const again = await warm(host, key({ chatId: "x", personUserId: "p1" }));
    expect(again.pid).not.toBe(released.pid);
  });

  it("M4g: stopChat during the start stops the starting process and the acquire gives the cold path", async () => {
    fake({ initMs: 2000 });
    const host = newHost();
    const acquiring = host.acquire(input(key()));
    await until(() => reports("child-acp").length === 1);
    const [acp] = reports("env-acp");
    expect(await host.stopChat({ companyId: "c1", agentId: "a1", chatId: "chat-1" }, "session_released")).toEqual({ stopped: 1, confirmed: true });
    expect(alive(acp.pid)).toBe(false);
    expect(await acquiring).toEqual({ kind: "cold", reason: "start_failed" });
    expect(host.size()).toBe(0);
  });

  it("a different Hermes home or command with the same fingerprint replaces the process", async () => {
    const host = newHost();
    const before = await warm(host, key());
    const otherHome = path.join(root, "hermes-home-2");
    fs.mkdirSync(otherHome);
    const moved = await host.acquire({ ...input(key()), hermesHome: otherHome });
    if (moved.kind !== "warm") throw new Error(moved.reason);
    expect(moved.process.pid).not.toBe(before.pid);
    await until(() => !alive(before.pid));
    const otherCommand = path.join(root, "hermes-2.mjs");
    fs.copyFileSync(command, otherCommand);
    fs.chmodSync(otherCommand, 0o755);
    const switched = await host.acquire({ ...input(key()), hermesHome: otherHome, command: otherCommand });
    if (switched.kind !== "warm") throw new Error(switched.reason);
    expect(switched.process.pid).not.toBe(moved.process.pid);
    await until(() => !alive(moved.process.pid));
  });

  it("a config change (new fingerprint) replaces the process", async () => {
    const host = newHost();
    const before = await warm(host, key(), voiceHostFingerprint({ model: "a", provider: "x" }));
    expect(voiceHostFingerprint({ provider: "x", model: "a" })).toBe(voiceHostFingerprint({ model: "a", provider: "x" }));
    expect(await host.stopStaleConfig({ companyId: "c1", agentId: "a1" }, voiceHostFingerprint({ model: "a", provider: "x" }))).toBe(0);
    const after = await warm(host, key(), voiceHostFingerprint({ model: "b", provider: "x" }));
    expect(after.pid).not.toBe(before.pid);
    await until(() => !alive(before.pid));
    expect(await host.stopStaleConfig({ companyId: "c1", agentId: "a1" }, "other")).toBe(1);
    await until(() => !alive(after.pid));
  });

  it("a switch-off during the start stops the starting process and gives the cold path", async () => {
    fake({ initMs: 2000 });
    const host = newHost();
    const pending = host.acquire(input(key()));
    await until(() => reports("child-acp").length === 1);
    const [acp] = reports("env-acp");
    const child = childOf("acp", acp.pid);
    expect(await host.stopWhere({ companyId: "c1" }, "switched_off")).toBe(1);
    expect(await pending).toEqual({ kind: "cold", reason: "start_failed" });
    await until(() => !alive(acp.pid) && !alive(child));
    expect(host.size()).toBe(0);
    await until(() => records().length === 0);
  });

  it("a stop during the bridge start leaves no open listener and no record", async () => {
    const before = openServers();
    const host = newHost();
    const pending = host.acquire(input(key())); // the start now waits on the bridge's listen
    const stopping = host.stopWhere({ companyId: "c1" }, "switched_off");
    expect(await pending).toEqual({ kind: "cold", reason: "start_failed" });
    await stopping;
    await until(() => openServers() === before);
    expect(reports("env-acp")).toHaveLength(0); // no hermes acp was spawned
    await until(() => records().length === 0);
  });

  it("a stop during the process record write deletes the record", async () => {
    const host = newHost();
    const write = fsp.writeFile.bind(fsp);
    let stopping: Promise<number> | null = null;
    vi.spyOn(fsp, "writeFile").mockImplementation((async (file: string, data: string, options: unknown) => {
      if (String(data).includes('"kind":"acp"') && !stopping) {
        stopping = host.stopWhere({ companyId: "c1" }, "switched_off");
        await stopping; // the stop finishes before this record exists
      }
      return write(file, data, options as Parameters<typeof write>[2]);
    }) as typeof fsp.writeFile);
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "start_failed" });
    expect(stopping).not.toBeNull();
    await until(() => records().length === 0);
  });

  it("a stop after the start releases everything", async () => {
    const before = openServers();
    const host = newHost();
    await warm(host, key());
    expect(openServers()).toBe(before + 1);
    await host.stopAll("switched_off");
    await until(() => openServers() === before && records().length === 0);
  });

  it("re-acquiring a key while its old process still stops keeps the shared service up", async () => {
    const host = newHost({ limits: { host: 3, company: 3, person: 3 } });
    const first = await warm(host, key());
    await until(() => reports("env-gateway").length === 1);
    const servicePid = reports("env-gateway")[0].pid;
    const stopping = host.stopWhere({ companyId: "c1" }, "idle"); // not awaited, as when an idle stop meets the next turn
    const second = await warm(host, key());
    await stopping;
    expect(alive(first.pid)).toBe(false);
    await new Promise((r) => setTimeout(r, 800));
    expect(second.stopped).toBe(false);
    expect(alive(servicePid)).toBe(true);
    expect((await second.prompt({ sessionId: "s", text: "hi" })).stopReason).toBe("end_turn");
  });

  it("a process that is still stopping counts against the limits", async () => {
    const host = newHost();
    await warm(host, key({ chatId: "x" }));
    const stopping = host.stopWhere({ companyId: "c1" }, "idle");
    expect(await host.acquire(input(key({ chatId: "y" })))).toEqual({ kind: "cold", reason: "limit_person" });
    await stopping;
    expect((await host.acquire(input(key({ chatId: "y" })))).kind).toBe("warm");
  });

  it("a client that gives up on a live process stops that process at once", async () => {
    fake({ hugeLine: true });
    const host = newHost();
    const proc = await warm(host, key());
    await expect(proc.prompt({ sessionId: "s", text: "hi" })).rejects.toThrow();
    await until(() => host.size() === 0 && !alive(proc.pid));
    await until(() => logs.some((l) => l.includes("reason=client_closed")));
    expect((await host.acquire(input(key()))).kind).toBe("warm");
  });

  it("a killed process frees its slot and the next acquire starts a new one", async () => {
    const host = newHost();
    const proc = await warm(host, key());
    process.kill(proc.pid!, "SIGKILL");
    await until(() => host.size() === 0);
    await expect(proc.prompt({ sessionId: "s", text: "hi" })).rejects.toThrow();
    const next = await warm(host, key());
    expect(next.pid).not.toBe(proc.pid);
  });

  it("the startup sweep kills what an earlier server left and deletes the records", async () => {
    const stateDir = path.join(root, "state");
    const crashed = newHost(); // stands for the server process before the restart
    const proc = await warm(crashed, key());
    const child = childOf("acp", proc.pid);
    await until(() => records().length === 1);
    // The earlier server is gone: its records name an owner that no longer runs.
    const dead = await deadProcess();
    for (const name of records()) setOwner(path.join(stateDir, name), dead);
    // A record whose pid now belongs to another process (here: this test runner) is not killed.
    fs.writeFileSync(path.join(stateDir, "proc-stale.json"), JSON.stringify({ kind: "acp", pid: process.pid, startTicks: "1", owner: dead }));
    const restarted = newHost();
    const result = await restarted.sweep();
    expect(result).toEqual({ killed: 1, removed: 2 });
    await until(() => !alive(proc.pid) && !alive(child));
    expect(fs.readdirSync(stateDir)).toEqual([]);
    expect(await sweepLeftovers(path.join(root, "missing"))).toEqual({ killed: 0, removed: 0 });
  });

  it("a sweep never signals a service, even one an earlier server recorded", async () => {
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const service = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await until(() => readStartTicks(service.pid!) !== null);
      const dead = await deadProcess();
      fs.writeFileSync(
        path.join(stateDir, "proc-service.json"),
        JSON.stringify({ kind: "service", pid: service.pid, startTicks: readStartTicks(service.pid!), owner: dead }),
      );
      expect(await sweepLeftovers(stateDir)).toEqual({ killed: 0, removed: 1 });
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(service.pid)).toBe(true);
    } finally {
      service.kill("SIGKILL");
    }
  });

  it("an owner whose pid now belongs to another process counts as gone", async () => {
    const stateDir = path.join(root, "state");
    const host = newHost();
    const proc = await warm(host, key());
    await until(() => records().length === 1);
    // The owner died and its pid was reused (here by this test runner, with another start time).
    for (const name of records()) setOwner(path.join(stateDir, name), { pid: process.pid, startTicks: "1" });
    expect(await sweepLeftovers(stateDir)).toEqual({ killed: 1, removed: 1 });
    await until(() => !alive(proc.pid));
  });

  it("a sweep on a host with a live process kills nothing", async () => {
    const host = newHost();
    const proc = await warm(host, key());
    await until(() => records().length === 1);
    expect(await host.sweep()).toEqual({ killed: 0, removed: 0 });
    await new Promise((r) => setTimeout(r, 300));
    expect(proc.stopped).toBe(false);
    expect(alive(proc.pid)).toBe(true);
    expect(records()).toHaveLength(1);
    expect((await proc.prompt({ sessionId: "s", text: "hi" })).stopReason).toBe("end_turn");
  });

  it("a sweep leaves the records of another live server alone", async () => {
    const stateDir = path.join(root, "state");
    const first = newHost();
    const proc = await warm(first, key());
    await until(() => records().length === 1);
    // Another server process that still runs owns these records.
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await until(() => readStartTicks(other.pid!) !== null);
      for (const name of records()) setOwner(path.join(stateDir, name), { pid: other.pid!, startTicks: readStartTicks(other.pid!) });
      expect(await sweepLeftovers(stateDir)).toEqual({ killed: 0, removed: 0 });
      expect(alive(proc.pid)).toBe(true);
      expect(records()).toHaveLength(1);
    } finally {
      other.kill("SIGKILL");
    }
  });
});

describe("voice session host: turns and cancel", () => {
  it("loads a session and logs the time from call start", async () => {
    const host = newHost();
    const proc = await warm(host, key());
    await proc.loadSession("sess-1", root, INSTRUCTIONS, ROUTE);
    expect(await proc.newSession(root, INSTRUCTIONS, ROUTE)).toBe("sess-new");
    expect(logs.some((l) => /session loaded \d+ ms after call start/.test(l))).toBe(true);
    const chunks: string[] = [];
    const result = await proc.prompt({ sessionId: "sess-1", text: "hi", onUpdate: (u) => chunks.push(String(u.update?.content?.text)) });
    expect(result.stopReason).toBe("end_turn");
    expect(chunks).toEqual([`[system: ${INSTRUCTIONS.length} chars in effect] [model: claude-sonnet-5-5 provider: anthropic reasoning: none turns: 6] hello`]);
  });

  it("refuses a second prompt while one runs", async () => {
    fake({ promptMs: 300 });
    const host = newHost();
    const proc = await warm(host, key());
    const first = proc.prompt({ sessionId: "s", text: "one" });
    await expect(proc.prompt({ sessionId: "s", text: "two" })).rejects.toThrow(/already runs a prompt/);
    await first;
  });

  it("cancel with a working ACP cancel: unbinds first, the prompt ends, the process stays", async () => {
    fake({ promptMs: 10_000 });
    const host = newHost();
    const proc = await warm(host, key());
    proc.bridge.bind({ runId: "run-1", runToken: "t" });
    const prompt = proc.prompt({ sessionId: "s", text: "long" });
    const cancel = proc.cancel();
    expect(proc.bridge.current()).toBeNull(); // revoked before the cancel is sent
    expect(await cancel).toEqual({ outcome: "prompt_ended", stopReason: "cancelled" });
    expect((await prompt).stopReason).toBe("cancelled");
    expect(alive(proc.pid)).toBe(true);
    expect(proc.stopped).toBe(false);
  });

  it("cancel without a working ACP cancel: killed after the grace, and says so", async () => {
    fake({ promptMs: 10_000, ignoreCancel: true });
    const host = newHost({ cancelGraceMs: 200 });
    const proc = await warm(host, key());
    const child = childOf("acp", proc.pid);
    const prompt = proc.prompt({ sessionId: "s", text: "long" });
    prompt.catch(() => {});
    const started = Date.now();
    expect(await proc.cancel()).toEqual({ outcome: "process_killed" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(alive(proc.pid)).toBe(false);
    await until(() => !alive(child));
    await expect(prompt).rejects.toThrow();
    expect(host.size()).toBe(0);
  });

  // M4f (PAR-15340): unbind, then the ACP cancel, then the kill only when the grace has passed.
  it("cancel order: unbind first, then the ACP cancel, then the kill after the grace", async () => {
    fake({ promptMs: 10_000, ignoreCancel: true });
    const host = newHost({ cancelGraceMs: 300 });
    const proc = await warm(host, key());
    proc.bridge.bind({ runId: "run-1", runToken: "t" });
    let unboundAt = 0;
    const unbind = proc.bridge.unbind.bind(proc.bridge);
    proc.bridge.unbind = (generation) => {
      unboundAt ||= Date.now();
      return unbind(generation);
    };
    const prompt = proc.prompt({ sessionId: "s", text: "long" });
    prompt.catch(() => {});
    const cancel = proc.cancel();
    expect(unboundAt).toBeGreaterThan(0); // synchronous, before anything is sent
    await until(() => fs.existsSync(path.join(home, "cancels.log")));
    const cancelledAt = Number(fs.readFileSync(path.join(home, "cancels.log"), "utf8").trim().split("\n")[0]);
    expect(cancelledAt).toBeGreaterThanOrEqual(unboundAt);
    expect(alive(proc.pid)).toBe(true); // the ACP cancel is not the kill
    expect(await cancel).toEqual({ outcome: "process_killed" });
    expect(Date.now() - cancelledAt).toBeGreaterThanOrEqual(250);
    expect(alive(proc.pid)).toBe(false);
  });

  it("a prompt over the maximum time is cancelled through the cancel path", async () => {
    fake({ promptMs: 10_000 });
    const host = newHost({ maxPromptMs: 200 });
    const proc = await warm(host, key());
    proc.bridge.bind({ runId: "run-1", runToken: "t" });
    expect((await proc.prompt({ sessionId: "s", text: "long" })).stopReason).toBe("cancelled");
    expect(proc.bridge.current()).toBeNull();
    expect(proc.stopped).toBe(false);
    expect(logs.some((l) => l.includes("prompt ran over 200 ms"))).toBe(true);
  });

  it("a hung prompt that ignores the cancel is killed and frees its slot", async () => {
    fake({ promptMs: 60_000, ignoreCancel: true });
    const host = newHost({ maxPromptMs: 200, cancelGraceMs: 200 });
    const proc = await warm(host, key());
    const child = childOf("acp", proc.pid);
    await expect(proc.prompt({ sessionId: "s", text: "long" })).rejects.toThrow();
    await until(() => host.size() === 0 && !alive(proc.pid) && !alive(child));
    await until(() => logs.some((l) => l.includes("reason=prompt_timeout")));
    expect((await host.acquire(input(key()))).kind).toBe("warm");
  });

  it("cancel with no prompt running does nothing", async () => {
    const host = newHost();
    const proc = await warm(host, key());
    expect(await proc.cancel()).toEqual({ outcome: "no_prompt" });
    expect(alive(proc.pid)).toBe(true);
  });

  it("a closed host starts nothing", async () => {
    const host = newHost();
    await host.close();
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "host_closed" });
  });

  it("a start that fails gives the cold path", async () => {
    const host = newHost();
    const result = await host.acquire({ ...input(key()), command: path.join(root, "missing-hermes") });
    expect(result).toEqual({ kind: "cold", reason: "start_failed" });
    expect(host.size()).toBe(0);
  });
});

describe("voice session host: credential file (PAR-15338)", () => {
  it("writes one file per process, readable by the service user only, with the bridge and the ids only", async () => {
    const host = newHost({ limits: { host: 3, company: 3, person: 3 } });
    const a = await warm(host, key({ chatId: "chat-1" }));
    const b = await warm(host, key({ chatId: "chat-2" }));
    expect(a.credentialFile).not.toBe(b.credentialFile);
    expect(credentialFiles()).toHaveLength(2);
    a.bridge.bind({ runId: "run-77", runToken: "run-token-of-turn" });
    const dir = path.join(root, "state");
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    const stat = fs.statSync(a.credentialFile);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.uid).toBe(process.getuid!());
    const text = fs.readFileSync(a.credentialFile, "utf8");
    const exported = Object.fromEntries([...text.matchAll(/^export (\w+)='([^']*)'$/gm)].map((m) => [m[1], m[2]]));
    expect(exported).toEqual({
      PAPERCLIP_API_URL: `${a.bridge.url}/api`,
      PAPERCLIP_API_KEY: a.bridge.token,
      PAPERCLIP_AGENT_ID: "a1",
      PAPERCLIP_COMPANY_ID: "c1",
      PAPERCLIP_TASK_ID: "chat-1",
    });
    // None of: a run token, the identity key, a secret env value, a per-run scratch path.
    for (const value of ["run-token-of-turn", "run-77", "run-token-secret", "identity-key", "ghp_secret", "/scratch/", b.bridge.token]) {
      expect(text).not.toContain(value);
    }
    const line = voiceCredentialPromptLine(a.credentialFile);
    expect(line).toContain(`. '${a.credentialFile}' &&`);
    expect(line).not.toContain(a.bridge.token);
  });

  it("sourcing the file sets the bridge credentials and unsets the identity key and stale scratch keys", async () => {
    const host = newHost();
    const proc = await warm(host, key());
    const out = execFileSync("/bin/sh", ["-c", `. '${proc.credentialFile}' && env`], {
      env: { ...RUN_ENV, PAPERCLIP_TASK_SCRATCH_DIR: "/scratch/run-0" },
      encoding: "utf8",
    });
    const env = Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(env.PAPERCLIP_API_URL).toBe(`${proc.bridge.url}/api`);
    expect(env.PAPERCLIP_API_KEY).toBe(proc.bridge.token);
    for (const name of ["PAPERCLIP_AGENT_PRIVATE_KEY", "PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_RUN_SCRATCH_DIR", "PAPERCLIP_TASK_SCRATCH_DIR", "PAPERCLIP_TMPDIR", "TMPDIR", "PAPERCLIP_RUN_ID"]) {
      expect(env[name]).toBeUndefined();
    }
  });

  it("the file is deleted when the process stops: stop, idle stop, killed process", async () => {
    const host = newHost({ idleMs: 300, limits: { host: 3, company: 3, person: 3 } });
    const stopped = await warm(host, key({ chatId: "x" }));
    await stopped.stop("switched_off");
    expect(fs.existsSync(stopped.credentialFile)).toBe(false);
    const idle = await warm(host, key({ chatId: "y" }));
    await until(() => !fs.existsSync(idle.credentialFile));
    const killed = await warm(host, key({ chatId: "z" }));
    process.kill(killed.pid!, "SIGKILL");
    await until(() => !fs.existsSync(killed.credentialFile));
    await until(() => credentialFiles().length === 0 && records().length === 0);
  });

  it("a stop during the credential write leaves no credential file and no record", async () => {
    const host = newHost();
    const write = fsp.writeFile.bind(fsp);
    let stopping: Promise<number> | null = null;
    vi.spyOn(fsp, "writeFile").mockImplementation((async (file: string, data: string, options: unknown) => {
      if (String(file).includes("cred-") && !stopping) {
        stopping = host.stopWhere({ companyId: "c1" }, "switched_off");
        await stopping;
      }
      return write(file, data, options as Parameters<typeof write>[2]);
    }) as typeof fsp.writeFile);
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "start_failed" });
    expect(stopping).not.toBeNull();
    await until(() => credentialFiles().length === 0 && records().length === 0);
  });

  it("the startup sweep deletes the files of an earlier server and orphans, and keeps live ones", async () => {
    const stateDir = path.join(root, "state");
    const crashed = newHost({ limits: { host: 3, company: 3, person: 3 } });
    const left = await warm(crashed, key({ chatId: "left" }));
    const live = await warm(crashed, key({ chatId: "live" }));
    const dead = await deadProcess();
    const leftRecord = `proc-${path.basename(left.credentialFile).slice("cred-".length, -".env".length)}.json`;
    setOwner(path.join(stateDir, leftRecord), dead);
    fs.writeFileSync(path.join(stateDir, "cred-orphan.env"), "export PAPERCLIP_API_KEY='x'\n", { mode: 0o600 });
    expect(await sweepLeftovers(stateDir)).toEqual({ killed: 1, removed: 2 });
    expect(fs.existsSync(left.credentialFile)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "cred-orphan.env"))).toBe(false);
    expect(fs.existsSync(live.credentialFile)).toBe(true);
    expect(credentialFiles()).toEqual([path.basename(live.credentialFile)]);
  });
});

describe("voice session host: instructions through the patched Hermes (PAR-15338, D6)", () => {
  it("sends the instructions on session/new and session/load; in effect on a warm turn, absent from the saved history", async () => {
    const host = newHost();
    const result = await host.acquire(input(key()));
    if (result.kind !== "warm") throw new Error(result.reason);
    const proc = result.process;
    const created = await proc.newSession(root, INSTRUCTIONS, ROUTE);
    await proc.loadSession("sess-old", root, INSTRUCTIONS, ROUTE);
    expect(reports("meta-session-new").map((r) => r.data)).toEqual([{ prompt: INSTRUCTIONS, route: ROUTE }]);
    expect(reports("meta-session-load").map((r) => r.data)).toEqual([{ prompt: INSTRUCTIONS, route: ROUTE }]);
    for (const sessionId of [created, "sess-old"]) {
      const chunks: string[] = [];
      await proc.prompt({ sessionId, text: "what do you do?", onUpdate: (u) => chunks.push(String(u.update?.content?.text)) });
      expect(chunks.join("")).toContain(`[system: ${INSTRUCTIONS.length} chars in effect]`);
      const history = fs.readFileSync(path.join(home, `history-${sessionId}.jsonl`), "utf8");
      expect(history).toContain("what do you do?");
      expect(history).not.toContain("INSTRUCTION-MARKER-7731");
      expect(history).not.toContain("You are Leo.");
    }
  });

  it("a warm turn never runs without instructions: no prompt on a session opened without them", async () => {
    const host = newHost();
    const result = await host.acquire(input(key()));
    if (result.kind !== "warm") throw new Error(result.reason);
    const proc = result.process;
    await expect(proc.prompt({ sessionId: "s", text: "hi" })).rejects.toBeInstanceOf(VoiceInstructionsError);
    await expect(proc.loadSession("s", root, "  ", ROUTE)).rejects.toMatchObject({ reason: "empty" });
    await expect(proc.newSession(root, "x".repeat(1024 * 1024 + 1), ROUTE)).rejects.toMatchObject({ reason: "too_large" });
    await expect(proc.prompt({ sessionId: "s", text: "hi" })).rejects.toBeInstanceOf(VoiceInstructionsError);
    expect(reports("meta-session-load")).toHaveLength(0);
    expect(fs.existsSync(path.join(home, "history-s.jsonl"))).toBe(false);
  });

  it("required (PiB condition 2): against a Hermes without the patch no warm process starts and the turn runs cold", async () => {
    fake({ unpatched: true });
    const host = newHost({ supportRecheckMs: 400 });
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "no_prompt_support" });
    const [probe] = reports("env-acp");
    await until(() => !alive(probe.pid) && !alive(childOf("acp", probe.pid)));
    expect(host.size()).toBe(0);
    await until(() => records().length === 0 && credentialFiles().length === 0);
    // Later turns go cold at once, without starting another process, until the recheck time.
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "no_prompt_support" });
    expect(reports("env-acp")).toHaveLength(1);
    expect(reports("meta-session-load")).toHaveLength(0);
    expect(logs.some((l) => l.includes("no per-session prompt support"))).toBe(true);
    // Once the patch is back, the next check after the recheck time goes warm.
    fake({});
    await new Promise((r) => setTimeout(r, 450));
    expect((await host.acquire(input(key()))).kind).toBe("warm");
  });

  it("a background service on pre-patch code fails closed: the process stops and later turns run cold", async () => {
    fake({ prePatchService: true });
    const host = newHost();
    const result = await host.acquire(input(key()));
    if (result.kind !== "warm") throw new Error(result.reason);
    const proc = result.process;
    await expect(proc.loadSession("s", root, INSTRUCTIONS, ROUTE)).rejects.toMatchObject({ reason: "unavailable" });
    expect(proc.stopped).toBe(true);
    await until(() => !alive(proc.pid) && !fs.existsSync(proc.credentialFile));
    await expect(proc.prompt({ sessionId: "s", text: "hi" })).rejects.toThrow();
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "no_prompt_support" });
    expect(reports("env-acp")).toHaveLength(1);
  });
});

describe("voice session host: the run's route through the patched Hermes (PAR-15552)", () => {
  beforeEach(() => {
    // The home's default is not the voice model: without the route a warm turn would run this one.
    fs.writeFileSync(path.join(home, "config.yaml"), "model:\n  default: claude-opus-5-5\n  provider: anthropic\n");
  });

  it("a session opened with the route runs every turn with it, not the home's default model", async () => {
    const host = newHost();
    const result = await host.acquire(input(key()));
    if (result.kind !== "warm") throw new Error(result.reason);
    const proc = result.process;
    const created = await proc.newSession(root, INSTRUCTIONS, ROUTE);
    await proc.loadSession("sess-old", root, INSTRUCTIONS, ROUTE);
    for (const sessionId of [created, created, "sess-old"]) {
      const chunks: string[] = [];
      await proc.prompt({ sessionId, text: "hi", onUpdate: (u) => chunks.push(String(u.update?.content?.text)) });
      expect(chunks.join("")).toContain("[model: claude-sonnet-5-5 provider: anthropic reasoning: none turns: 6]");
      expect(chunks.join("")).not.toContain("claude-opus-5-5");
    }
    expect(reports("meta-session-new").map((r) => r.data)).toEqual([{ prompt: INSTRUCTIONS, route: ROUTE }]);
  });

  it("never opens a session without the run's model", async () => {
    const host = newHost();
    const result = await host.acquire(input(key()));
    if (result.kind !== "warm") throw new Error(result.reason);
    await expect(result.process.newSession(root, INSTRUCTIONS, { model: " " })).rejects.toMatchObject({ reason: "empty" });
    expect(reports("meta-session-new")).toHaveLength(0);
  });

  it("a Hermes with the prompt patch but without the route: no warm process, later turns cold without a start", async () => {
    fake({ noRoute: true });
    const host = newHost({ supportRecheckMs: 60_000 });
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "no_route_support" });
    const [probe] = reports("env-acp");
    await until(() => !alive(probe.pid) && !alive(childOf("acp", probe.pid)));
    expect(host.size()).toBe(0);
    await until(() => records().length === 0 && credentialFiles().length === 0);
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "no_prompt_support" });
    expect(reports("env-acp")).toHaveLength(1);
    expect(reports("meta-session-new")).toHaveLength(0);
  });

  it("a background service that predates the route fails closed: the process stops and later turns run cold", async () => {
    fake({ preRouteService: true });
    const host = newHost();
    const result = await host.acquire(input(key()));
    if (result.kind !== "warm") throw new Error(result.reason);
    const proc = result.process;
    await expect(proc.newSession(root, INSTRUCTIONS, ROUTE)).rejects.toMatchObject({ reason: "unavailable" });
    expect(proc.stopped).toBe(true);
    await until(() => !alive(proc.pid));
    expect(await host.acquire(input(key()))).toEqual({ kind: "cold", reason: "no_prompt_support" });
    expect(reports("env-acp")).toHaveLength(1);
  });
});
