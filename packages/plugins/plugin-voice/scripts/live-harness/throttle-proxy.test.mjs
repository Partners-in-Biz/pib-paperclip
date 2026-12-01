// node --test packages/plugins/plugin-voice/scripts/live-harness/
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("a server that closes the connection with data still queued: every byte arrives", async () => {
  const size = 1_000_000;
  const origin = createServer((_q, r) => { r.writeHead(200, { Connection: "close", "Content-Length": size }); r.end(Buffer.alloc(size, 97)); });
  await new Promise((ok) => origin.listen(0, "127.0.0.1", ok));
  const port = 8900 + Math.floor(Math.random() * 90);
  const proxy = spawn(process.execPath, [fileURLToPath(new URL("./throttle-proxy.mjs", import.meta.url)), "--port", String(port), "--host", "127.0.0.1"], { stdio: "ignore" });
  try {
    await new Promise((ok) => setTimeout(ok, 800));
    const { stdout: out } = await promisify(execFile)("curl", ["-s", "--proxytunnel", "-x", `http://127.0.0.1:${port}`, "-o", "/dev/null", "-w", "%{size_download}", `http://127.0.0.1:${origin.address().port}/`], { timeout: 20_000 });
    assert.equal(Number(out), size);
  } finally {
    proxy.kill("SIGTERM");
    origin.close();
  }
});
