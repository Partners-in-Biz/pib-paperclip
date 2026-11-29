// Fake `hermes` for the voice session host tests (PAR-15337). Not shipped.
// `gateway run --quiet`: the background service. `acp --accept-hooks`: a
// minimal ACP agent. Each mode writes its env and parent pid to HERMES_HOME
// and starts one child process, so tests can check that a stop kills children.
// Behaviour is read from $HERMES_HOME/fake.json.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const home = process.env.HERMES_HOME;
const mode = process.argv[2];
const config = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "fake.json"), "utf8"));
  } catch {
    return {};
  }
};
const report = (name, value) => fs.writeFileSync(path.join(home, `${name}-${process.pid}.json`), JSON.stringify(value));

report(`env-${mode}`, { env: process.env, ppid: process.ppid, argv: process.argv.slice(2) });
if (mode === "gateway" && fs.existsSync(path.join(home, "owner"))) process.exit(0); // another service owns the home
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
report(`child-${mode}`, { pid: sleeper.pid });
process.on("exit", () => sleeper.kill("SIGKILL"));
process.on("SIGTERM", () => process.exit(0));

if (mode === "gateway") {
  setInterval(() => {}, 1000);
  // Like Hermes's --idle-exit: the service ends itself (here soon, so no test leaves one behind).
  if (process.argv.includes("--idle-exit")) setTimeout(() => process.exit(0), config().idleExitMs ?? 5000);
} else if (mode === "acp") {
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let active = null;
  // Like the PAR-15335 patch: the per-session prompt lives in memory only; the saved
  // history ($HERMES_HOME/history-<session>.jsonl) holds user and assistant messages.
  const systemPrompts = new Map();
  const historyFile = (sessionId) => path.join(home, `history-${sessionId}.jsonl`);
  const save = (sessionId, role, text) => fs.appendFileSync(historyFile(sessionId), `${JSON.stringify({ role, text })}\n`);
  // `unpatched`: no `_meta` in initialize, `_meta` ignored. `prePatchService`: patched viewer, old service.
  const takePrompt = (msg, cfg) => {
    const prompt = msg.params?._meta?.["pib.systemPrompt"];
    if (prompt === undefined || cfg.unpatched) return true;
    if (cfg.prePatchService) {
      send({ id: msg.id, error: { code: -32603, message: "Internal error", data: { details: "pib_system_prompt_unavailable: the running gateway predates the patch" } } });
      return false;
    }
    report(`meta-${msg.method.replace("/", "-")}`, { prompt });
    return prompt;
  };
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("close", () => process.exit(0));
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const cfg = config();
    if (msg.method === "initialize") {
      const agentCapabilities = cfg.unpatched ? { loadSession: true } : { loadSession: true, _meta: { "pib.perSessionSystemPrompt": true } };
      setTimeout(() => send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities } }), cfg.initMs ?? 0);
    }
    else if (msg.method === "session/new") {
      const prompt = takePrompt(msg, cfg);
      if (prompt === false) return;
      if (typeof prompt === "string") systemPrompts.set("sess-new", prompt);
      send({ id: msg.id, result: { sessionId: "sess-new" } });
    }
    else if (msg.method === "session/load") {
      const prompt = takePrompt(msg, cfg);
      if (prompt === false) return;
      if (typeof prompt === "string") systemPrompts.set(msg.params.sessionId, prompt);
      setTimeout(() => send({ id: msg.id, result: {} }), cfg.loadMs ?? 0);
    }
    else if (msg.method === "session/prompt") {
      const { sessionId } = msg.params;
      // The reply shows which system prompt is in effect; only the two messages are saved.
      const userText = msg.params.prompt?.map((p) => p.text).join("") ?? "";
      const replyText = systemPrompts.has(sessionId) ? `[system: ${systemPrompts.get(sessionId).length} chars in effect] hello` : "hello";
      save(sessionId, "user", userText);
      save(sessionId, "assistant", replyText);
      // A line over the client's 16 MiB limit, with no newline: the client must give up on the stream.
      if (cfg.hugeLine) {
        process.stdout.write("x".repeat(17 * 1024 * 1024));
        return;
      }
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyText } } } });
      const finish = (stopReason) => {
        clearTimeout(active?.timer);
        active = null;
        send({ id: msg.id, result: { stopReason } });
      };
      active = { finish, timer: setTimeout(() => finish("end_turn"), cfg.promptMs ?? 20) };
    } else if (msg.method === "session/cancel") {
      // When the cancel arrived, for the cancel-order tests (M4f).
      fs.appendFileSync(path.join(home, "cancels.log"), `${Date.now()}\n`);
      if (active && !cfg.ignoreCancel) active.finish("cancelled");
    }
  });
}
