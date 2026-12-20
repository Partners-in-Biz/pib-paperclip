// The gateway may only call loopback (plan rev 6; the systemd unit also denies other egress).
// Source scan: every outbound primitive is listed here, and each call names 127.0.0.1.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const files = readdirSync(SRC).filter((f) => f.endsWith(".mjs"));
const source = Object.fromEntries(files.map((f) => [f, readFileSync(SRC + f, "utf8")]));

test("no module imports an outbound client other than node:http request and node:net connect", () => {
  const allowed = {
    "proxy.mjs": ['import { request as httpRequest } from "node:http";', 'import { connect } from "node:net";'],
    "gateway.mjs": ['import { createServer } from "node:http";'],
  };
  for (const [file, text] of Object.entries(source)) {
    for (const line of text.split("\n").filter((l) => /from\s+"node:(http|https|http2|net|tls|dgram|dns|child_process|worker_threads)"/.test(l))) {
      assert.ok((allowed[file] ?? []).includes(line.trim()), `${file}: unexpected network import: ${line.trim()}`);
    }
    assert.ok(!/\bfetch\s*\(|\bnew\s+WebSocket\b|\bXMLHttpRequest\b/.test(text), `${file}: fetch/WebSocket not allowed`);
  }
});

test("every outbound call in proxy.mjs targets 127.0.0.1", () => {
  const text = source["proxy.mjs"];
  const httpCalls = [...text.matchAll(/httpRequest\(\{([\s\S]*?)\}\)?;?\n/g)];
  const netCalls = [...text.matchAll(/\bconnect\(([^)]*)\)/g)];
  assert.equal(httpCalls.length, 1, "one upstream HTTP call site");
  assert.equal(netCalls.length, 1, "one upstream WS call site");
  assert.match(httpCalls[0][1], /host:\s*"127\.0\.0\.1"/);
  assert.match(netCalls[0][1], /preview\.upstreamPort,\s*"127\.0\.0\.1"/);
});
