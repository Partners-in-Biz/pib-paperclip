#!/usr/bin/env node
// A mobile-network stand-in for the iOS Simulator (PAR-16011). The Simulator uses the Mac's network, and Network Link
// Conditioner needs sudo and the Additional Tools for Xcode, so this shapes the board's traffic instead: a local
// HTTP/CONNECT proxy that caps each direction's bandwidth and adds delay. Default profile "lte": uplink 1 Mbps,
// downlink 5 Mbps, 100 ms round trip (50 ms each way, charged to every chunk and to the CONNECT).
//
//   node throttle-proxy.mjs --host paperclip.partnersinbiz.online --service Wi-Fi
//
// `--service` points the Mac's automatic proxy configuration (PAC) at this proxy for `--host` only, and removes it on
// exit. Everything else goes direct, and a dead proxy falls back to DIRECT, so a crash cannot cut the Mac's network.
// Safari honours the PAC; node and curl do not, so the harness's own API calls are not shaped. Stats print on exit.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import { Transform } from "node:stream";

const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg("port", "8899"));
const UP_KBPS = Number(arg("up-kbps", "1000"));
const DOWN_KBPS = Number(arg("down-kbps", "5000"));
const RTT_MS = Number(arg("rtt-ms", "100"));
const HOST = arg("host", "paperclip.partnersinbiz.online");
const SERVICE = arg("service", null);
const stats = { connections: 0, up: 0, down: 0, profile: { upKbps: UP_KBPS, downKbps: DOWN_KBPS, rttMs: RTT_MS } };

/** Bandwidth cap plus fixed delay: a chunk leaves when the link has sent the ones before it, and not before arrival + delay. */
function shape(kbps, delayMs, count) {
  let linkFree = 0;
  let lastPushAt = 0; // wall-clock time of the last scheduled push: flush must wait for it, or a backlog is cut off
  let closed = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      const now = Date.now();
      linkFree = Math.max(linkFree, now) + (chunk.length * 8) / kbps; // bits / (kbit/s) = ms
      count(chunk.length);
      const wait = Math.max(0, linkFree - now) + delayMs;
      lastPushAt = Math.max(lastPushAt, now + wait);
      setTimeout(() => { if (!closed) this.push(chunk); }, wait);
      cb();
    },
    // Source ended (the server closed with data still queued): end the client only after every delayed chunk is out.
    flush(cb) { setTimeout(() => { closed = true; cb(); }, Math.max(0, lastPushAt - Date.now()) + 20); },
    destroy(err, cb) { closed = true; cb(err); },
  });
}

function tunnel(client, host, port, head) {
  stats.connections += 1;
  const server = net.connect(port, host);
  server.setNoDelay(true);
  const half = RTT_MS / 2;
  server.once("connect", () => {
    setTimeout(() => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) server.write(head);
      client.pipe(shape(UP_KBPS, half, (n) => { stats.up += n; })).pipe(server);
      server.pipe(shape(DOWN_KBPS, half, (n) => { stats.down += n; })).pipe(client);
    }, RTT_MS);
  });
  const end = () => { client.destroy(); server.destroy(); };
  server.on("error", end); client.on("error", end); // no client.end() on server close: the downstream shaper ends the client once it has drained (pipe end).
}

const pac = `function FindProxyForURL(url, host) { return host === "${HOST}" ? "PROXY 127.0.0.1:${PORT}; DIRECT" : "DIRECT"; }\n`;
const proxy = createServer((req, res) => {
  if (req.url === "/proxy.pac") { stats.pacFetches = (stats.pacFetches ?? 0) + 1; res.writeHead(200, { "Content-Type": "application/x-ns-proxy-autoconfig" }); res.end(pac); return; }
  if (req.url === "/stats") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(stats)); return; }
  res.writeHead(501); res.end("CONNECT only");
});
proxy.on("connect", (req, client, head) => {
  const [host, port] = req.url.split(":");
  tunnel(client, host, Number(port) || 443, head);
});
proxy.listen(PORT, "127.0.0.1", () => {
  if (SERVICE) execFileSync("networksetup", ["-setautoproxyurl", SERVICE, `http://127.0.0.1:${PORT}/proxy.pac`]);
  console.error(`throttle-proxy on 127.0.0.1:${PORT}: ${HOST} up ${UP_KBPS} kbps, down ${DOWN_KBPS} kbps, rtt ${RTT_MS} ms${SERVICE ? `, PAC set on ${SERVICE}` : ""}`);
});

let done = false;
const stop = () => {
  if (done) return;
  done = true;
  if (SERVICE) { try { execFileSync("networksetup", ["-setautoproxystate", SERVICE, "off"]); } catch {} }
  console.error(JSON.stringify(stats));
  process.exit(process.exitCode ?? 0);
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, stop);
// A throw in the listen callback (networksetup failing) or EADDRINUSE must not leave the Mac pointed at a dead proxy.
process.on("uncaughtException", (e) => { console.error(e); process.exitCode = 1; stop(); });
process.on("exit", () => { if (!done && SERVICE) { try { execFileSync("networksetup", ["-setautoproxystate", SERVICE, "off"]); } catch {} } });
