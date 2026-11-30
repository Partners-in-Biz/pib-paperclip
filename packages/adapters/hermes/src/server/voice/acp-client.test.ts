import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { AcpClient, AcpRequestError } from "./acp-client.js";

/** In-memory stand-in for a `hermes acp` child: `sent` holds what the client wrote. */
function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout });
  const sent: unknown[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) sent.push(JSON.parse(line));
  });
  const reply = (message: unknown) => stdout.write(`${JSON.stringify(message)}\n`);
  const client = new AcpClient(child as never);
  const tick = () => new Promise((r) => setTimeout(r, 10));
  return { child, client, sent, reply, tick, stdout };
}

describe("AcpClient", () => {
  it("matches answers to requests and routes session updates", async () => {
    const { client, sent, reply, tick, stdout } = fakeChild();
    const updates: unknown[] = [];
    client.onUpdate = (u) => updates.push(u);
    const answer = client.request("session/new", { cwd: "/w" });
    await tick();
    expect(sent[0]).toEqual({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w" } });
    reply({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk" } } });
    await tick();
    expect(updates).toEqual([{ sessionId: "s", update: { sessionUpdate: "agent_message_chunk" } }]);
    // Split across chunks: the client buffers to the newline.
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s" } });
    stdout.write(line.slice(0, 10));
    stdout.write(`${line.slice(10)}\n`);
    await expect(answer).resolves.toEqual({ sessionId: "s" });
  });

  it("rejects with the ACP error", async () => {
    const { client, reply, tick } = fakeChild();
    const answer = client.request("session/load", {});
    await tick();
    reply({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "no such session" } });
    await expect(answer).rejects.toMatchObject({ name: "AcpRequestError", code: -32602 });
  });

  it("allows a permission request once and refuses unknown agent requests", async () => {
    const { sent, reply, tick } = fakeChild();
    reply({
      jsonrpc: "2.0",
      id: "p1",
      method: "session/request_permission",
      params: { options: [{ kind: "reject_once", optionId: "no" }, { kind: "allow_once", optionId: "yes" }] },
    });
    reply({ jsonrpc: "2.0", id: "f1", method: "fs/read_text_file", params: {} });
    await tick();
    expect(sent).toEqual([
      { jsonrpc: "2.0", id: "p1", result: { outcome: { outcome: "selected", optionId: "yes" } } },
      { jsonrpc: "2.0", id: "f1", error: { code: -32601, message: "client does not support fs/read_text_file" } },
    ]);
  });

  it("never picks a standing grant: without allow_once the request is cancelled", async () => {
    const { sent, reply, tick } = fakeChild();
    reply({
      jsonrpc: "2.0",
      id: "p2",
      method: "session/request_permission",
      params: { options: [{ kind: "allow_always", optionId: "always" }, { kind: "reject_once", optionId: "no" }] },
    });
    await tick();
    expect(sent).toEqual([{ jsonrpc: "2.0", id: "p2", result: { outcome: { outcome: "cancelled" } } }]);
  });

  it("rejects every pending request when the process exits, and later ones at once", async () => {
    const { child, client } = fakeChild();
    const pending = client.request("session/prompt", {});
    child.emit("exit", null, "SIGKILL");
    await expect(pending).rejects.toMatchObject({ code: "exited" });
    await expect(client.request("session/new", {})).rejects.toBeInstanceOf(AcpRequestError);
    expect(client.closed).toBe(true);
  });

  it("calls onClosed once, also for a line over the size limit", async () => {
    const { client, stdout, tick } = fakeChild();
    const reasons: string[] = [];
    client.onClosed = (reason) => reasons.push(reason);
    stdout.write("x".repeat(16 * 1024 * 1024 + 1));
    await tick();
    client.close("again");
    expect(reasons).toEqual(["hermes acp sent a line over the size limit"]);
    expect(client.closed).toBe(true);
  });

  it("times a request out", async () => {
    const { client } = fakeChild();
    await expect(client.request("initialize", {}, { timeoutMs: 20 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("survives a non-JSON line and a throwing update listener", async () => {
    const { client, reply, tick, stdout } = fakeChild();
    client.onUpdate = () => {
      throw new Error("listener fault");
    };
    const answer = client.request("session/new", {});
    await tick();
    stdout.write("not json\n");
    reply({ jsonrpc: "2.0", method: "session/update", params: {} });
    reply({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    await expect(answer).resolves.toEqual({ ok: true });
  });
});
