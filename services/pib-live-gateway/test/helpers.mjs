import { request } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const KEY = "k".repeat(40);
export const OLD_KEY = "o".repeat(40);
export const OTHER_KEY = "x".repeat(40);
export const GB = 1024 ** 3;

export function tempDir() {
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), "pib-live-test-"));
}

/** Plain HTTP request with full header control (fetch cannot set Host). */
export function http({ port, method = "GET", path = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.end(typeof body === "string" ? body : JSON.stringify(body));
    else req.end();
  });
}

export function adminCall(gw, method, path, body) {
  return http({
    port: gw.adminPort,
    method,
    path,
    headers: { host: `127.0.0.1:${gw.adminPort}`, "content-type": "application/json" },
    body,
  }).then((r) => ({ ...r, json: r.body ? JSON.parse(r.body) : null }));
}
