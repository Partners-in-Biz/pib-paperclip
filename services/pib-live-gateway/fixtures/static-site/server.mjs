// Tiny static fixture for Stage A (PAR-21273). Listens on 127.0.0.1:$PORT only and, like
// Storybook/Vite, refuses any Host other than its own loopback address. GET /egress-probe tries
// one outbound connection (TEST-NET-1, never routable) and reports what happened, so the T9a
// measurement can show the unit's egress deny from inside a real child.
import { createServer, request } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1) throw new Error("PORT is required");
const dir = fileURLToPath(new URL("./", import.meta.url));
const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "application/javascript"],
};

const server = createServer((req, res) => {
  if (req.headers.host !== `127.0.0.1:${port}`) {
    res.writeHead(403, { "content-type": "text/plain" });
    return res.end("Invalid host");
  }
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/egress-probe") {
    const out = request({ host: "192.0.2.1", port: 80, path: "/", timeout: 1500 }, () => {});
    const done = (result) => {
      if (res.writableEnded) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result }));
    };
    out.on("response", () => (done("connected"), out.destroy()));
    out.on("timeout", () => (done("timeout"), out.destroy()));
    out.on("error", (e) => done(`denied:${e.code ?? "error"}`));
    return out.end();
  }
  const f = FILES[path];
  if (!f) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  res.writeHead(200, { "content-type": f[1] });
  res.end(readFileSync(dir + f[0]));
});
server.listen(port, "127.0.0.1");
