import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

import { execute, prewarmHermesVoiceCall } from "./execute.js";
import { sessionCodec } from "./index.js";
import { AcpRequestError } from "./voice/acp-client.js";
import { VoiceInstructionsError } from "./voice/session-instructions.js";
import { createFakeVoiceHost, type FakeProcessBehaviour } from "./voice/test-fixtures/fake-voice-host.js";
import {
  hasVoiceWarmChatForTest,
  releaseWarmVoiceSession,
  resetVoiceWarmChatsForTest,
  setReleasedChatTtlForTest,
  setVoiceSessionHost,
  stopVoiceWarmChats,
} from "./voice/warm-session.js";

// Voice M4e (PAR-15339): the warm branch and the call-start pre-warm, against an in-memory host
// and a real cold `hermes` capture process.
const COLD_SESSION = "20261129_100000_coldaa";
const INSTRUCTIONS = "You are the fixture agent. INSTRUCTION-MARKER-4410.";
const D5_LINE = "This is a voice turn: it has the Paperclip API but no secret env values.";
const KEY = { companyId: "company-1", agentId: "agent-1", chatId: "chat-1", personUserId: "user-1" };

let dir: string;
let home: string;
let command: string;
let capturePath: string;
let credentialFile: string;
let instructionsFilePath: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-voice-warm-"));
  home = path.join(dir, "home");
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, "config.yaml"), "model:\n  default: claude-sonnet-5-5\n  provider: anthropic\n");
  command = path.join(dir, "hermes.cjs");
  capturePath = path.join(dir, "cold.jsonl");
  credentialFile = path.join(dir, "cred-1.env");
  instructionsFilePath = path.join(dir, "AGENTS.md");
  await fs.writeFile(instructionsFilePath, INSTRUCTIONS);
  await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CAPTURE_PATH, JSON.stringify({ args, resumeRoute: process.env.HERMES_PIB_RESUME_RUN_ROUTE ?? null }) + "\\n");
// The turn lands in the shared store (M4g tests read it back as the session history).
const qf = args.indexOf("--query-file");
const query = qf >= 0 ? fs.readFileSync(args[qf + 1], "utf8") : args.includes("-q") ? args[args.indexOf("-q") + 1] : "";
fs.appendFileSync(require("node:path").join(require("node:path").dirname(process.env.CAPTURE_PATH), "transcript.log"), query.split("\\n").join(" ") + "\\n");
console.log("cold reply\\nsession_id: " + (args.includes("--resume") ? args[args.indexOf("--resume") + 1] : "${COLD_SESSION}"));
`, { mode: 0o700 });
});

afterEach(async () => {
  setVoiceSessionHost(null);
  resetVoiceWarmChatsForTest();
  await fs.rm(dir, { recursive: true, force: true });
});

/** Hermes's store: `source` says who created each session ("acp" warm, "tool" cold). */
function writeStore(rows: Array<{ id: string; source: string; input?: number; output?: number }>) {
  const db = new DatabaseSync(path.join(home, "state.db"));
  db.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, parent_session_id TEXT, input_tokens REAL, output_tokens REAL, cache_read_tokens REAL, cache_write_tokens REAL, estimated_cost_usd REAL, actual_cost_usd REAL)");
  for (const row of rows) {
    db.prepare("INSERT OR REPLACE INTO sessions (id, source, input_tokens, output_tokens) VALUES (?, ?, ?, ?)").run(row.id, row.source, row.input ?? 0, row.output ?? 0);
  }
  db.close();
}

function config(): Record<string, unknown> {
  return {
    hermesCommand: command, provider: "anthropic", model: "claude-sonnet-5-5", cwd: dir,
    instructionsFilePath, env: { CAPTURE_PATH: capturePath, HERMES_HOME: home }, timeoutSec: 10, graceSec: 1,
    postTurnExitGraceSec: 0,
  };
}

function voiceContext(overrides: Partial<AdapterExecutionContext> = {}, savedSessionId: string | null = null): AdapterExecutionContext & { cancellationReady: number } {
  const ctx = {
    cancellationReady: 0,
    runId: "run-voice-1",
    authToken: "run-token-SECRET-1",
    agent: { id: KEY.agentId, companyId: KEY.companyId, name: "Fixture", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: savedSessionId ? { sessionId: savedSessionId } : null, sessionDisplayId: null, taskKey: KEY.chatId },
    config: config(),
    runtimeTools: {
      version: 1, guidance: "Runtime tools guidance", mcpEndpoint: "http://127.0.0.1:9/mcp",
      rest: { connectionsSearch: "http://127.0.0.1:9/s", connectionRequest: "http://127.0.0.1:9/r" },
      bearerToken: "runtime-tool-token-SECRET", expiresAt: "2099-01-01T00:00:00Z", tools: ["connections_search", "connection_request"],
    },
    context: {
      issueId: KEY.chatId,
      paperclipVoiceWarm: { chatId: KEY.chatId, personUserId: KEY.personUserId },
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: KEY.chatId, title: "Chat", status: "in_review" },
        comments: [{ id: "c1", body: "What is on my list today?" }],
        commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
        fallbackFetchNeeded: false,
        voiceTurnNote: D5_LINE,
      },
    },
    onLog: async () => {},
    ...overrides,
  } as AdapterExecutionContext & { cancellationReady: number };
  ctx.onCancellationReady = async () => {
    ctx.cancellationReady += 1;
  };
  return ctx;
}

async function until(check: () => boolean, ms = 8_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${label} not met in ${ms} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function coldRuns(): Promise<Array<{ args: string[]; resumeRoute: string | null }>> {
  return (await fs.readFile(capturePath, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function prewarm(
  savedSessionId: string | null,
  runActive = false,
  recheck?: () => Promise<"agent_paused" | null>,
  cfg = config(),
  readRunActive?: () => Promise<boolean>,
) {
  return prewarmHermesVoiceCall({
    key: KEY, config: cfg, agent: { id: KEY.agentId, companyId: KEY.companyId, name: "Fixture" },
    instructionsFilePath, cwd: dir, savedSessionId, runActive, readRunActive, recheck,
  });
}

function install(behaviour: FakeProcessBehaviour = {}) {
  const fake = createFakeVoiceHost(credentialFile, behaviour);
  setVoiceSessionHost(fake.host);
  return fake;
}

describe("Hermes warm voice turn (M4e)", () => {
  it("runs the first turn warm after the call-start pre-warm opened a new session with the instructions", async () => {
    const fake = install({ prompt: async ({ sessionId, onUpdate }) => {
      onUpdate?.({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Two items." } } });
      return { stopReason: "end_turn", usage: { inputTokens: 900, outputTokens: 40, cachedReadTokens: 100 } };
    } });
    expect(await prewarm(null)).toEqual({ kind: "loaded", sessionId: "sess-new" });
    const [newSession] = fake.calls.filter((c) => c.op === "newSession");
    expect(newSession!.args[0]).toBe(dir);
    expect(String(newSession!.args[1])).toContain("INSTRUCTION-MARKER-4410");
    expect(fake.ops()).not.toContain("loadSession");

    const ctx = voiceContext();
    const result = await execute(ctx);
    expect(await coldRuns()).toEqual([]);
    expect(ctx.cancellationReady).toBe(1);
    expect(fake.binds).toEqual([{ runId: "run-voice-1", runToken: "run-token-SECRET-1" }]);
    expect(fake.bridge.current()).toBeNull();
    const text = String(fake.calls.find((c) => c.op === "prompt")!.args[1]);
    expect(text).toContain("What is on my list today?");
    expect(text).toContain(D5_LINE);
    expect(text).toContain(`. '${credentialFile}' &&`);
    // The run token and the runtime-tool token never reach the process.
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("INSTRUCTION-MARKER-4410");
    expect(result).toMatchObject({
      exitCode: 0,
      summary: "Two items.",
      sessionParams: { sessionId: "sess-new" },
      usage: { inputTokens: 900, outputTokens: 40, cachedInputTokens: 100 },
      usageBasis: "per_run",
      resultJson: { voiceWarm: true, session_id: "sess-new" },
    });
    expect(Object.keys(result.sessionParams!)).toEqual(["sessionId"]);
  });

  it("books the session row delta from Hermes's store when it is readable", async () => {
    writeStore([{ id: "sess-acp", source: "acp", input: 1000, output: 100 }]);
    install({ prompt: async () => {
      writeStore([{ id: "sess-acp", source: "acp", input: 1600, output: 130 }]);
      return { stopReason: "end_turn", usage: { inputTokens: 1600, outputTokens: 130 } };
    } });
    await prewarm("sess-acp");
    const result = await execute(voiceContext({}, "sess-acp"));
    expect(result.usage).toEqual({ inputTokens: 600, outputTokens: 30, cachedInputTokens: 0 });
  });

  it("upgrade-safe: a session last saved by a cold run resumes warm, and a warm-saved session resumes cold", async () => {
    // Created warm earlier (source acp), then a typed cold run resumed and saved it in the old shape.
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const savedByCold = sessionCodec.deserialize({ sessionId: "sess-acp" });
    const fake = install();
    expect(await prewarm(String(savedByCold!.sessionId))).toEqual({ kind: "loaded", sessionId: "sess-acp" });
    const warm = await execute(voiceContext({}, String(savedByCold!.sessionId)));
    expect(fake.calls.find((c) => c.op === "loadSession")!.args[0]).toBe("sess-acp");
    expect(warm.resultJson).toMatchObject({ voiceWarm: true });

    // The reverse: a typed (cold) turn resumes what the warm turn saved.
    const saved = sessionCodec.deserialize(sessionCodec.serialize(warm.sessionParams ?? null));
    const typed = voiceContext({ runId: "run-typed" }, String(saved!.sessionId));
    delete (typed.context as Record<string, unknown>).paperclipVoiceWarm;
    const cold = await execute(typed);
    const [run] = await coldRuns();
    expect(run!.args.slice(run!.args.indexOf("--resume"), run!.args.indexOf("--resume") + 2)).toEqual(["--resume", "sess-acp"]);
    // PAR-15552: a warm-created session saved the home's launch; the run's own flags ride its prompts.
    expect(run!.resumeRoute).toBe("1");
    expect(cold.sessionParams).toEqual({ sessionId: "sess-acp" });
  });

  it("never loads a session a cold run created first: that chat's voice turns run cold", async () => {
    writeStore([{ id: COLD_SESSION, source: "tool" }]);
    const fake = install();
    expect(await prewarm(COLD_SESSION)).toEqual({ kind: "cold", reason: "cold_created_session" });
    const result = await execute(voiceContext({}, COLD_SESSION));
    expect(fake.ops()).not.toContain("loadSession");
    expect(fake.ops()).not.toContain("prompt");
    expect(fake.binds).toEqual([]);
    expect((await coldRuns())[0]!.args).toContain(COLD_SESSION);
    // A session a cold run created keeps Hermes's resume check: no opt-in.
    expect((await coldRuns())[0]!.resumeRoute).toBeNull();
    expect(result.sessionParams).toEqual({ sessionId: COLD_SESSION });
    // The cold run's session is still cold-created: the kept process does not load it afterwards.
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.ops()).not.toContain("loadSession");
  });

  it("a run active at call start: the process is kept, the turn runs cold, and the session loads after that run", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    expect(await prewarm("sess-acp", true)).toEqual({ kind: "kept", reason: "run_active" });
    expect(fake.ops()).toEqual([]);
    await execute(voiceContext({}, "sess-acp"));
    expect(await coldRuns()).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.ops()).toEqual(["loadSession"]);
    // The next turn runs warm.
    const next = await execute(voiceContext({ runId: "run-voice-2" }, "sess-acp"));
    expect(next.resultJson).toMatchObject({ voiceWarm: true });
    expect(await coldRuns()).toHaveLength(1);
  });

  it("a turn during the load waits for it, then runs warm", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install({ loadSession: () => new Promise((r) => setTimeout(r, 300)) });
    const loading = prewarm("sess-acp");
    await new Promise((r) => setTimeout(r, 30));
    const result = await execute(voiceContext({}, "sess-acp"));
    await loading;
    expect(result.resultJson).toMatchObject({ voiceWarm: true });
    expect(await coldRuns()).toEqual([]);
    expect(fake.ops()).toEqual(["loadSession", "prompt"]);
  });

  it("a turn while the process is still starting waits for it and the session, then runs warm", async () => {
    const fake = install({ acquireMs: 300 });
    const starting = prewarm(null);
    await new Promise((r) => setTimeout(r, 30));
    const result = await execute(voiceContext());
    expect(await starting).toEqual({ kind: "loaded", sessionId: "sess-new" });
    expect(result.resultJson).toMatchObject({ voiceWarm: true });
    expect(fake.ops()).toEqual(["newSession", "prompt"]);
    expect(await coldRuns()).toEqual([]);
  });

  it("a load that takes over 3 s: the loading process is released (M4g), the turn runs cold, and a new process loads after it", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    let slow = true;
    const fake = install({ loadSession: () => new Promise((r) => setTimeout(r, slow ? 3_400 : 0)) });
    const loading = prewarm("sess-acp");
    await new Promise((r) => setTimeout(r, 30));
    const first = fake.process;
    slow = false;
    const logs: string[] = [];
    const result = await execute(voiceContext({ onLog: async (_s, line) => { logs.push(line); } }, "sess-acp"));
    expect(logs.join("")).toContain("Voice turn runs cold (load_pending)");
    expect(result.resultJson).not.toMatchObject({ voiceWarm: true });
    expect(await coldRuns()).toHaveLength(1);
    // The load ran beside the cold run: that process gave the session up before the run started.
    expect(first.stopped).toBe(true);
    expect(fake.stopReason()).toBe("session_released");
    expect(await loading).toEqual({ kind: "cold", reason: "released" });
    await until(() => fake.calls.filter((c) => c.op === "loadSession").length === 2);
    expect(fake.process).not.toBe(first);
    const next = await execute(voiceContext({ runId: "run-voice-2" }, "sess-acp"));
    expect(next.resultJson).toMatchObject({ voiceWarm: true });
  }, 15_000);

  it.each(["unavailable", "empty", "too_large"] as const)("VoiceInstructionsError(%s) after a warm acquire: that turn runs cold, no warm retry", async (reason) => {
    const fake = install({ newSession: async () => { throw new VoiceInstructionsError(reason, "no instructions"); } });
    expect(await prewarm(null)).toEqual({ kind: "cold", reason: `instructions_${reason}` });
    const result = await execute(voiceContext());
    expect(await coldRuns()).toHaveLength(1);
    expect(fake.ops().filter((op) => op === "newSession")).toHaveLength(1);
    expect(fake.ops()).not.toContain("prompt");
    expect(result.exitCode).toBe(0);
  });

  it("a prompt the process refuses before sending runs that same turn cold", async () => {
    install({ prompt: async () => { throw new VoiceInstructionsError("empty", "not opened with instructions"); } });
    await prewarm(null);
    const result = await execute(voiceContext());
    expect(await coldRuns()).toHaveLength(1);
    expect(result.resultJson).not.toMatchObject({ voiceWarm: true });
  });

  it("re-checks the switches after acquire and stops the process when one is off", async () => {
    const fake = install();
    expect(await prewarm(null, false, async () => "agent_paused")).toEqual({ kind: "cold", reason: "agent_paused" });
    expect(fake.stopReason()).toBe("agent_paused");
    expect(fake.ops()).toEqual(["stop"]);
    await execute(voiceContext());
    expect(await coldRuns()).toHaveLength(1);
  });

  it("cancel: unbinds, runs the host cancel and reports its outcome", async () => {
    const controller = new AbortController();
    let release: (v: { stopReason: string }) => void = () => {};
    const fake = install({
      prompt: () => new Promise((resolve) => {
        release = resolve;
        setTimeout(() => controller.abort(), 10);
      }),
      cancel: async () => {
        release({ stopReason: "cancelled" });
        return { outcome: "prompt_ended", stopReason: "cancelled" };
      },
    });
    await prewarm(null);
    const result = await execute(voiceContext({ signal: controller.signal }));
    expect(fake.ops()).toContain("cancel");
    expect(fake.bridge.current()).toBeNull();
    expect(result).toMatchObject({ errorCode: "hermes_voice_cancelled", resultJson: {
      voiceCancel: "prompt_ended", warmTurnTermination: { kind: "prompt_ended", stopReason: "cancelled" },
    } });
  });

  // M4f (PAR-15340): the typed proof Stop needs. Only "prompt ended" and "process killed" give one.
  it.each([
    [{ outcome: "process_killed" } as const, { kind: "process_killed" }],
    [{ outcome: "unverified" } as const, undefined],
    [{ outcome: "no_prompt" } as const, undefined],
  ])("cancel outcome %o gives Stop the proof %o", async (outcome, proof) => {
    const controller = new AbortController();
    let fail: (e: Error) => void = () => {};
    install({
      prompt: () => new Promise((_resolve, reject) => {
        fail = reject;
        setTimeout(() => controller.abort(), 10);
      }),
      cancel: async () => {
        fail(new AcpRequestError("session/prompt", "exited", "process exited"));
        return outcome;
      },
    });
    await prewarm(null);
    const result = await execute(voiceContext({ signal: controller.signal }));
    expect(result).toMatchObject({ errorCode: "hermes_voice_cancelled", resultJson: { voiceCancel: outcome.outcome } });
    expect(result.resultJson?.warmTurnTermination).toEqual(proof);
  });

  it("a Stop before the prompt is sent never sends it, and says the prompt ended unsent", async () => {
    const controller = new AbortController();
    const fake = install({ cancel: async () => ({ outcome: "no_prompt" }) });
    await prewarm(null);
    const result = await execute(voiceContext({
      signal: controller.signal,
      onLog: async (_s, line) => {
        if (line.includes("runs warm in session")) controller.abort();
      },
    }));
    expect(fake.ops()).not.toContain("prompt");
    expect(fake.bridge.current()).toBeNull();
    expect(result.resultJson).toMatchObject({ voiceCancel: "no_prompt", warmTurnTermination: { kind: "prompt_ended", stopReason: "not_sent" } });
  });

  it("cancelled with no cancel from the run and no timeout (the host's prompt ceiling): a failed run, not exitCode 0", async () => {
    install({ prompt: async ({ sessionId, onUpdate }) => {
      onUpdate?.({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial" } } });
      return { stopReason: "cancelled" };
    } });
    await prewarm(null);
    const result = await execute(voiceContext());
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_voice_prompt_cancelled");
    expect(result.timedOut).toBe(false);
    expect(result.resultJson).toMatchObject({ voiceWarm: true, stopReason: "cancelled" });
    expect(result.resultJson).not.toHaveProperty("voiceCancel");
    expect(await coldRuns()).toEqual([]);
  });

  it.each(["command", "home"] as const)("a changed Hermes %s since the pre-warm: the old process stops (config_changed) and the turn runs cold", async (changed) => {
    const fake = install();
    await prewarm(null);
    const next = config();
    if (changed === "command") {
      const other = path.join(dir, "hermes-other.cjs");
      await fs.copyFile(command, other);
      await fs.chmod(other, 0o700);
      next.hermesCommand = other;
    } else {
      const otherHome = path.join(dir, "home-other");
      await fs.mkdir(otherHome);
      await fs.copyFile(path.join(home, "config.yaml"), path.join(otherHome, "config.yaml"));
      next.env = { CAPTURE_PATH: capturePath, HERMES_HOME: otherHome };
    }
    const logs: string[] = [];
    await execute(voiceContext({ config: next, onLog: async (_s, line) => { logs.push(line); } }));
    expect(fake.stopReason()).toBe("config_changed");
    expect(fake.ops()).not.toContain("prompt");
    expect(logs.join("")).toContain("Voice turn runs cold (config_changed)");
    expect(await coldRuns()).toHaveLength(1);
  });

  it("a bridge still bound to another turn: this turn runs cold, the other binding is kept", async () => {
    const fake = install();
    await prewarm(null);
    fake.bridge.bind({ runId: "run-other", runToken: "other-token" });
    const result = await execute(voiceContext());
    expect(fake.ops()).not.toContain("prompt");
    expect(await coldRuns()).toHaveLength(1);
    expect(result.resultJson).not.toMatchObject({ voiceWarm: true });
    expect(fake.bridge.current()).toMatchObject({ runId: "run-other" });
  });

  it("without the warm context (a typed turn, or the setting at \"profile\") nothing warm is used", async () => {
    const fake = install();
    await prewarm(null);
    const typed = voiceContext();
    delete (typed.context as Record<string, unknown>).paperclipVoiceWarm;
    await execute(typed);
    expect(fake.ops()).toEqual(["newSession"]);
    expect(await coldRuns()).toHaveLength(1);
  });
});

describe("Hermes warm voice turn: the run's route on the warm session (PAR-15552)", () => {
  // The voice profile as the heartbeat applies it: model, turn limit and reasoning flag.
  const voiceConfig = () => ({ ...config(), model: "claude-sonnet-5-5", maxTurnsPerRun: 6, extraArgs: ["--reasoning", "none"] });
  const VOICE_ROUTE = { model: "claude-sonnet-5-5", provider: "anthropic", reasoning: "none", maxTurns: 6 };

  it("a Hermes home whose default model is another one: the session opens with the voice route and the turn runs warm", async () => {
    await fs.writeFile(path.join(home, "config.yaml"), "model:\n  default: some/other-model\n  provider: openai-api\n");
    const fake = install();
    expect(await prewarm(null, false, undefined, voiceConfig())).toEqual({ kind: "loaded", sessionId: "sess-new" });
    expect(fake.calls.find((c) => c.op === "newSession")!.args[2]).toEqual(VOICE_ROUTE);
    const result = await execute(voiceContext({ config: voiceConfig() }));
    expect(result).toMatchObject({ exitCode: 0, model: "claude-sonnet-5-5", resultJson: { voiceWarm: true } });
    expect(await coldRuns()).toEqual([]);
  });

  it("a route that changed since the session opened: that turn runs cold, then the session reopens with the new route", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    await prewarm("sess-acp", false, undefined, voiceConfig());
    const logs: string[] = [];
    const changed = { ...voiceConfig(), maxTurnsPerRun: 4 };
    await execute(voiceContext({ config: changed, onLog: async (_s, line) => { logs.push(line); } }, "sess-acp"));
    expect(logs.join("")).toContain("Voice turn runs cold (route_changed)");
    expect(fake.ops()).not.toContain("prompt");
    expect(await coldRuns()).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    const loads = fake.calls.filter((c) => c.op === "loadSession");
    expect(loads.map((c) => c.args[3])).toEqual([VOICE_ROUTE, { ...VOICE_ROUTE, maxTurns: 4 }]);
    const next = await execute(voiceContext({ runId: "run-voice-2", config: changed }, "sess-acp"));
    expect(next.resultJson).toMatchObject({ voiceWarm: true });
  });

  it("a typed cold run that resumes the warm-created session runs with the agent's own flags, not the voice route", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    install();
    await prewarm("sess-acp", false, undefined, voiceConfig());
    const typed = voiceContext({ runId: "run-typed", config: { ...config(), model: "claude-opus-5-5", maxTurnsPerRun: 40, extraArgs: ["--reasoning", "high"] } }, "sess-acp");
    delete (typed.context as Record<string, unknown>).paperclipVoiceWarm;
    await execute(typed);
    const [run] = await coldRuns();
    const flag = (name: string) => run!.args[run!.args.lastIndexOf(name) + 1];
    expect([flag("-m"), flag("--provider"), flag("--max-turns"), flag("--reasoning")]).toEqual(["claude-opus-5-5", "anthropic", "40", "high"]);
    expect(run!.args).toContain("--resume");
    expect(run!.resumeRoute).toBe("1");
  });

  it("call start for a config whose turns cannot run warm (no saved session) starts no process", async () => {
    const fake = install();
    expect(await prewarm(null, false, undefined, { ...voiceConfig(), persistSession: false })).toEqual({ kind: "cold", reason: "not_warm_eligible" });
    expect(fake.acquires).toEqual([]);
    expect(fake.ops()).toEqual([]);
  });
});

describe("Hermes warm voice turn: `hermes chat` flags `hermes acp` cannot take run cold (PAR-15612)", () => {
  it.each([
    { key: "toolsets", extra: { toolsets: "web,terminal" }, flag: "-t" },
    { key: "enabledToolsets", extra: { enabledToolsets: ["web", "terminal"] }, flag: "-t" },
    { key: "checkpoints", extra: { checkpoints: true }, flag: "--checkpoints" },
    { key: "worktreeMode", extra: { worktreeMode: true }, flag: "-w" },
    { key: "verbose", extra: { verbose: true }, flag: "-v" },
    { key: "extraArgs --toolsets", extra: { extraArgs: ["--toolsets=web"] }, flag: "--toolsets=web" },
  ])("$key: call start starts no process and the voice turn runs cold with $flag", async ({ extra, flag }) => {
    const fake = install();
    const cfg = { ...config(), ...extra };
    expect(await prewarm(null, false, undefined, cfg)).toEqual({ kind: "cold", reason: "not_warm_eligible" });
    expect(fake.acquires).toEqual([]);
    const result = await execute(voiceContext({ config: cfg }));
    expect(fake.acquires).toEqual([]);
    expect(fake.ops()).toEqual([]);
    expect(result.resultJson).not.toMatchObject({ voiceWarm: true });
    const runs = await coldRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args).toContain(flag);
  });

  it("toolsets that are all interactive add no -t, so the agent still runs warm", async () => {
    install();
    const cfg = { ...config(), toolsets: "clarify" };
    expect(await prewarm(null, false, undefined, cfg)).toEqual({ kind: "loaded", sessionId: "sess-new" });
    expect((await execute(voiceContext({ config: cfg }))).resultJson).toMatchObject({ voiceWarm: true });
    expect(await coldRuns()).toEqual([]);
  });
});

describe("Voice M4g: one session owner at a time between the warm host and other runs (PAR-15341)", () => {
  const CHAT = { companyId: KEY.companyId, agentId: KEY.agentId, chatId: KEY.chatId };
  const transcript = async () => (await fs.readFile(path.join(dir, "transcript.log"), "utf8").catch(() => "")).trim();

  /**
   * A fake process backed by the shared store: `session/load` reads the history from the store (the
   * cold runs' transcript) at load time, each warm turn adds to it, and the reply is the history the
   * process holds. So a reply shows what the warm copy of the session knew.
   */
  function storeBacked(extra: FakeProcessBehaviour = {}) {
    let held: string[] = [];
    return install({
      loadSession: async () => {
        held = (await transcript()).split("\n").filter(Boolean);
      },
      prompt: async ({ sessionId, text, onUpdate }) => {
        const line = text.split("\n").join(" ");
        held.push(line);
        await fs.appendFile(path.join(dir, "transcript.log"), `${line}\n`);
        onUpdate?.({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: held.join(" | ") } } });
        return { stopReason: "end_turn" };
      },
      ...extra,
    });
  }

  function turn(body: string, overrides: Partial<AdapterExecutionContext> = {}, savedSessionId: string | null = "sess-acp", typed = false) {
    const ctx = voiceContext(overrides, savedSessionId);
    const context = ctx.context as Record<string, unknown> & { paperclipWake: Record<string, unknown> };
    context.paperclipWake = { ...context.paperclipWake, comments: [{ id: `c-${body}`, body }] };
    if (typed) {
      delete context.paperclipVoiceWarm;
      delete context.paperclipWake.voiceTurnNote;
    }
    return ctx;
  }

  it("a typed message between two warm turns stops the host, and the next voice turn knows what the typed turn said", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = storeBacked();
    expect(await prewarm("sess-acp")).toEqual({ kind: "loaded", sessionId: "sess-acp" });
    const first = await execute(turn("VOICE-ONE"));
    expect(first.resultJson).toMatchObject({ voiceWarm: true });
    const firstProcess = fake.process;

    // The typed message's run: session preparation makes the host release the session first.
    expect(await releaseWarmVoiceSession(CHAT, "other_run")).toEqual({ outcome: "released" });
    expect(firstProcess.stopped).toBe(true);
    expect(fake.stopReason()).toBe("session_released");
    // Then it runs the normal way: cold, resuming the shared session.
    await execute(turn("TYPED-MARKER buy milk", { runId: "run-typed" }, "sess-acp", true));
    const [typedRun] = await coldRuns();
    expect(typedRun!.args.slice(typedRun!.args.indexOf("--resume"), typedRun!.args.indexOf("--resume") + 2)).toEqual(["--resume", "sess-acp"]);

    // The next voice turn: no process holds the session, so it runs cold on the store the typed turn wrote.
    const logs: string[] = [];
    const second = await execute(turn("VOICE-TWO", { runId: "run-voice-2", onLog: async (_s, line) => { logs.push(line); } }));
    expect(logs.join("")).toContain("Voice turn runs cold (released)");
    expect(second.sessionParams).toEqual({ sessionId: "sess-acp" });
    expect((await coldRuns())[1]!.args).toContain("sess-acp");

    // Afterwards the host reloads from the shared store in a new process; the next warm turn knows both turns.
    await until(() => fake.calls.filter((c) => c.op === "loadSession").length === 2);
    expect(fake.process).not.toBe(firstProcess);
    const third = await execute(turn("VOICE-THREE", { runId: "run-voice-3" }));
    expect(third.resultJson).toMatchObject({ voiceWarm: true });
    expect(String(third.resultJson?.result)).toContain("TYPED-MARKER buy milk");
    expect(String(third.resultJson?.result)).toContain("VOICE-TWO");
    expect(await coldRuns()).toHaveLength(2);
  });

  it("a cold fallback while the process is still starting loses no turn: the process is kept and loads after that run", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = storeBacked({ acquireMs: 3_400 });
    const starting = prewarm("sess-acp");
    await new Promise((r) => setTimeout(r, 30));
    const logs: string[] = [];
    await execute(turn("FIRST-TURN-MARKER", { onLog: async (_s, line) => { logs.push(line); } }));
    expect(logs.join("")).toContain("Voice turn runs cold (load_pending)");
    // Nothing was loaded yet, so nothing is released: the process is kept and does not load beside the run.
    expect(fake.ops()).not.toContain("stopChat");
    expect(await starting).toEqual({ kind: "kept", reason: "run_active" });
    await until(() => fake.ops().includes("loadSession"));
    expect(fake.calls.filter((c) => c.op === "loadSession")).toHaveLength(1);
    expect(fake.process.stopped).toBe(false);
    const next = await execute(turn("SECOND-TURN", { runId: "run-voice-2" }));
    expect(next.resultJson).toMatchObject({ voiceWarm: true });
    // The turn that ran cold is in the warm session: no turn was lost.
    expect(String(next.resultJson?.result)).toContain("FIRST-TURN-MARKER");
    expect(await coldRuns()).toHaveLength(1);
  }, 15_000);

  it("a session reset stops the host; the turn after it starts a new session cold", async () => {
    const fake = install();
    expect(await prewarm(null)).toEqual({ kind: "loaded", sessionId: "sess-new" });
    expect(await releaseWarmVoiceSession(CHAT, "session_reset")).toEqual({ outcome: "released" });
    expect(fake.process.stopped).toBe(true);
    expect(fake.stopReason()).toBe("session_reset");
    const logs: string[] = [];
    const result = await execute(voiceContext({ onLog: async (_s, line) => { logs.push(line); } }, null));
    expect(logs.join("")).toContain("Voice turn runs cold (released)");
    expect(fake.ops()).not.toContain("prompt");
    expect((await coldRuns())[0]!.args).not.toContain("--resume");
    expect(result.sessionParams).toEqual({ sessionId: COLD_SESSION });
  });

  it("a release while the process is still starting stops it; the chat is kept and reloads after the next voice run", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install({ acquireMs: 400 });
    const starting = prewarm("sess-acp");
    // Release while the start is in flight (not after a fixed sleep: the call start reads the
    // instructions and the provider before it acquires, which can take longer on a loaded runner).
    await until(() => fake.acquires.length === 1, 4_000, "the call-start acquire");
    expect(await releaseWarmVoiceSession(CHAT, "other_run")).toEqual({ outcome: "released" });
    expect(await starting).toEqual({ kind: "cold", reason: "released" });
    expect(fake.ops()).not.toContain("loadSession");
    const logs: string[] = [];
    await execute(voiceContext({ onLog: async (_s, line) => { logs.push(line); } }, "sess-acp"));
    expect(logs.join("")).toContain("Voice turn runs cold (released)");
    await until(() => fake.ops().includes("loadSession"), 6_000, "the reload after the cold run");
    expect((await execute(voiceContext({ runId: "run-voice-2" }, "sess-acp"))).resultJson).toMatchObject({ voiceWarm: true });
  }, 15_000);

  // Vera (review): each branch of `takeWarmVoiceTurn` that runs a turn cold while the process holds the
  // saved session must release it before the cold run starts, or the two own one session.
  it.each([
    {
      reason: "session_mismatch",
      saved: "sess-other",
      change: async () => ({ config: config() }),
    },
    {
      reason: "instructions_changed",
      saved: "sess-acp",
      change: async () => {
        await fs.writeFile(instructionsFilePath, `${INSTRUCTIONS}\nNew line the agent's owner added.`);
        return { config: config() };
      },
    },
    {
      reason: "route_changed",
      saved: "sess-acp",
      change: async () => ({ config: { ...config(), maxTurnsPerRun: 4 } }),
    },
  ])("a warm turn that goes cold on $reason releases the process before the cold run, then the reload loads what that run saved", async ({ reason, saved, change }) => {
    writeStore([{ id: "sess-acp", source: "acp" }, { id: "sess-other", source: "acp" }]);
    const fake = storeBacked();
    expect(await prewarm("sess-acp")).toEqual({ kind: "loaded", sessionId: "sess-acp" });
    const first = fake.process;
    const overrides = await change();
    let stoppedAtColdStart: boolean | null = null;
    const result = await execute(turn(`COLD-${reason}`, {
      ...overrides,
      onLog: async (_s, line) => {
        if (line.includes("Voice turn runs cold")) {
          expect(line).toContain(`(${reason})`);
          stoppedAtColdStart = first.stopped;
        }
      },
    }, saved));
    // The process was gone before the cold run resumed the session: never two owners.
    expect(stoppedAtColdStart).toBe(true);
    expect(fake.calls.find((c) => c.op === "stopChat")!.args[1]).toBe("session_released");
    expect(fake.stopReason()).toBe("session_released");
    expect(fake.calls.filter((c) => c.op === "prompt")).toEqual([]);
    expect(result.sessionParams).toEqual({ sessionId: saved });
    expect((await coldRuns())[0]!.args).toContain(saved);
    // After the cold run a new process loads the session that run saved, with what the run said.
    await until(() => fake.calls.filter((c) => c.op === "loadSession").length === 2);
    expect(fake.process).not.toBe(first);
    expect(fake.calls.filter((c) => c.op === "loadSession").map((c) => c.args[0])).toEqual(["sess-acp", saved]);
    const next = await execute(turn("AFTER", { runId: "run-voice-2", ...overrides }, saved));
    expect(next.resultJson).toMatchObject({ voiceWarm: true });
    expect(String(next.resultJson?.result)).toContain(`COLD-${reason}`);
  });

  it("a released chat that no turn or call start reloads is forgotten after the TTL", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    setReleasedChatTtlForTest(50);
    await prewarm("sess-acp");
    await releaseWarmVoiceSession(CHAT, "other_run");
    expect(hasVoiceWarmChatForTest(CHAT)).toBe(true);
    await until(() => !hasVoiceWarmChatForTest(CHAT), 2_000);
    // Nothing reloads afterwards: the next voice turn finds no record and starts no process.
    const logs: string[] = [];
    await execute(voiceContext({ onLog: async (_s, line) => { logs.push(line); } }, "sess-acp"));
    expect(logs.join("")).toContain("Voice turn runs cold (not_prewarmed)");
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.acquires).toHaveLength(1);
  });

  it("a released chat that is reloaded before the TTL keeps its record", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    setReleasedChatTtlForTest(150);
    await prewarm("sess-acp");
    await releaseWarmVoiceSession(CHAT, "other_run");
    await execute(voiceContext({}, "sess-acp"));
    await until(() => fake.calls.filter((c) => c.op === "loadSession").length === 2);
    await new Promise((r) => setTimeout(r, 250));
    expect(hasVoiceWarmChatForTest(CHAT)).toBe(true);
    expect((await execute(voiceContext({ runId: "run-voice-2" }, "sess-acp"))).resultJson).toMatchObject({ voiceWarm: true });
  });

  // PAR-15806: "run active" was read once before the process start; a run that starts (and releases the
  // chat) in that time must not find the session loaded beside it. The call start reads it again.
  it("a second call start while a run starts during the first one's process start: kept, never loaded beside the run", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = storeBacked({ acquireMs: 600 });
    let active = false;
    const readRunActive = async () => active;
    const first = prewarm("sess-acp", false, undefined, config(), readRunActive);
    await new Promise((r) => setTimeout(r, 50));
    const second = prewarm("sess-acp", false, undefined, config(), readRunActive);
    await new Promise((r) => setTimeout(r, 50));
    // A typed run starts on the chat and releases it; both starts read "no run active" before it.
    active = true;
    await releaseWarmVoiceSession(CHAT, "other_run");
    expect(await first).toEqual({ kind: "cold", reason: "released" });
    expect(await second).toEqual({ kind: "kept", reason: "run_active" });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.ops()).not.toContain("loadSession");
  }, 15_000);

  it("a release before the call start reaches the chat, then a run active on the second read: no load", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    // No record yet: the release has nothing to stop.
    expect(await releaseWarmVoiceSession(CHAT, "other_run")).toEqual({ outcome: "none" });
    const reads: boolean[] = [];
    // The first read (the caller's) said no run; the second read sees the run that released the chat.
    expect(await prewarm("sess-acp", false, undefined, config(), async () => { reads.push(true); return true; }))
      .toEqual({ kind: "kept", reason: "run_active" });
    expect(reads).toHaveLength(1);
    expect(fake.acquires).toHaveLength(1);
    expect(fake.ops()).not.toContain("loadSession");
    expect(fake.process.stopped).toBe(false);
  });

  it("a second read that fails counts as a run active: the session is not opened", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    expect(await prewarm("sess-acp", false, undefined, config(), async () => { throw new Error("db down"); }))
      .toEqual({ kind: "kept", reason: "run_active" });
    expect(fake.ops()).not.toContain("loadSession");
  });

  it("a second read that finds no run opens the session as before", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    expect(await prewarm("sess-acp", false, undefined, config(), async () => false)).toEqual({ kind: "loaded", sessionId: "sess-acp" });
    expect(fake.calls.filter((c) => c.op === "loadSession")).toHaveLength(1);
  });

  it("nothing warm for the chat: the release reports none and stops nothing", async () => {
    expect(await releaseWarmVoiceSession(CHAT, "other_run")).toEqual({ outcome: "none" });
    const fake = install();
    expect(await releaseWarmVoiceSession(CHAT, "other_run")).toEqual({ outcome: "none" });
    expect(fake.ops()).toEqual(["stopChat"]);
  });

  it("the kill switch after a release forgets the chat: no reload starts a process", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    const fake = install();
    await prewarm("sess-acp");
    await releaseWarmVoiceSession(CHAT, "other_run");
    await stopVoiceWarmChats({ companyId: KEY.companyId }, "switched_off");
    const logs: string[] = [];
    await execute(voiceContext({ onLog: async (_s, line) => { logs.push(line); } }, "sess-acp"));
    expect(logs.join("")).toContain("Voice turn runs cold (not_prewarmed)");
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.acquires).toHaveLength(1);
  });

  it("upgrade-safe: a session saved by the previous release resumes after a release, cold by the other run and warm after the reload; a restart mid-call resumes it cold", async () => {
    writeStore([{ id: "sess-acp", source: "acp" }]);
    // The shape the previous release (M4e/M4h) saved for a warm or cold turn.
    const saved = sessionCodec.deserialize(sessionCodec.serialize({ sessionId: "sess-acp" }));
    const savedId = String(saved!.sessionId);
    const fake = install();
    await prewarm(savedId);
    await releaseWarmVoiceSession(CHAT, "other_run");
    const typed = voiceContext({ runId: "run-typed" }, savedId);
    delete (typed.context as Record<string, unknown>).paperclipVoiceWarm;
    expect((await execute(typed)).sessionParams).toEqual({ sessionId: "sess-acp" });
    await execute(voiceContext({ runId: "run-voice-2" }, savedId));
    await until(() => fake.calls.filter((c) => c.op === "loadSession").length === 2);
    expect(fake.calls.filter((c) => c.op === "loadSession").map((c) => c.args[0])).toEqual(["sess-acp", "sess-acp"]);
    expect((await execute(voiceContext({ runId: "run-voice-3" }, savedId))).resultJson).toMatchObject({ voiceWarm: true });

    // A deploy lands mid-call: the new server process has a new host and no chat records.
    install();
    const after = await execute(voiceContext({ runId: "run-voice-4" }, savedId));
    expect(after.resultJson).not.toMatchObject({ voiceWarm: true });
    expect((await coldRuns()).at(-1)!.args).toContain("sess-acp");
  });
});
