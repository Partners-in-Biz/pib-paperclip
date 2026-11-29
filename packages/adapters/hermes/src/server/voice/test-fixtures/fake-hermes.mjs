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
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("close", () => process.exit(0));
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const cfg = config();
    if (msg.method === "initialize") {
      setTimeout(() => send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }), cfg.initMs ?? 0);
    }
    else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "sess-new" } });
    else if (msg.method === "session/load") setTimeout(() => send({ id: msg.id, result: {} }), cfg.loadMs ?? 0);
    else if (msg.method === "session/prompt") {
      const { sessionId } = msg.params;
      // A line over the client's 16 MiB limit, with no newline: the client must give up on the stream.
      if (cfg.hugeLine) {
        process.stdout.write("x".repeat(17 * 1024 * 1024));
        return;
      }
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
      const finish = (stopReason) => {
        clearTimeout(active?.timer);
        active = null;
        send({ id: msg.id, result: { stopReason } });
      };
      active = { finish, timer: setTimeout(() => finish("end_turn"), cfg.promptMs ?? 20) };
    } else if (msg.method === "session/cancel") {
      if (active && !cfg.ignoreCancel) active.finish("cancelled");
    }
  });
}
