import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { rewriteLocation, rewriteRequestHeaders, rewriteResponseHeaders, stripFrameAncestors } from "../src/headers.mjs";
import { CLIENT_TAG, decodeBody, injectClient } from "../src/inject.mjs";

const ORIGIN = "https://paperclip.partnersinbiz.online";

test("upstream framing headers are stripped and ours are set", () => {
  const out = rewriteResponseHeaders(
    {
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'; img-src *",
      "content-security-policy-report-only": "frame-ancestors 'self'",
      "x-robots-tag": "all",
      "referrer-policy": "unsafe-url",
      "transfer-encoding": "chunked",
      connection: "keep-alive",
      "content-type": "text/html",
      "set-cookie": ["__Host-live=evil; Path=/; Secure", "app=1"],
    },
    ORIGIN,
  );
  assert.equal(out["x-frame-options"], undefined);
  assert.equal(out["transfer-encoding"], undefined);
  assert.equal(out.connection, undefined);
  assert.equal(out["content-security-policy-report-only"], undefined);
  assert.deepEqual(out["content-security-policy"], ["default-src 'self'; img-src *", `frame-ancestors ${ORIGIN}`]);
  assert.equal(out["x-robots-tag"], "noindex, nofollow");
  assert.equal(out["referrer-policy"], "no-referrer");
  assert.deepEqual(out["set-cookie"], ["app=1"], "upstream cannot overwrite our session cookie");
  assert.equal(out["content-type"], "text/html");
});

test("stripFrameAncestors keeps other directives", () => {
  assert.equal(stripFrameAncestors("frame-ancestors 'none'"), "");
  assert.equal(stripFrameAncestors("script-src 'self';FRAME-ANCESTORS *;"), "script-src 'self'");
});

test("request headers: our cookie never reaches upstream, identity encoding requested", () => {
  const out = rewriteRequestHeaders(
    {
      host: "x.live.example",
      cookie: "__Host-live=secret; app=1",
      "accept-encoding": "gzip, br",
      "x-forwarded-for": "6.6.6.6",
      connection: "keep-alive",
    },
    { host: "x.live.example", upstreamPort: 41001, remoteAddress: "127.0.0.1" },
  );
  assert.equal(out.cookie, "app=1");
  assert.equal(out["accept-encoding"], "identity");
  assert.equal(out.host, "127.0.0.1:41001");
  assert.equal(out["x-forwarded-host"], "x.live.example");
  assert.equal(out["x-forwarded-for"], "127.0.0.1");
  assert.equal(out.connection, undefined);
  const solo = rewriteRequestHeaders({ cookie: "__Host-live=secret" }, { host: "h", upstreamPort: 1 });
  assert.equal(solo.cookie, undefined);
});

test("injection lands after <head>, else before </body>, else at the end, once", () => {
  assert.equal(injectClient("<html><head lang=en><title>t</title>"), `<html><head lang=en>${CLIENT_TAG}<title>t</title>`);
  assert.equal(injectClient("<p>x</p></BODY>"), `<p>x</p>${CLIENT_TAG}</BODY>`);
  assert.equal(injectClient("<p>x</p>"), `<p>x</p>${CLIENT_TAG}`);
  assert.equal(injectClient(injectClient("<head></head>")), injectClient("<head></head>"));
  assert.ok(!injectClient("<header>x</header>").startsWith(`<header>${CLIENT_TAG}`), "<header> is not <head>");
});

test("compressed bodies are decoded; unknown encodings pass through", () => {
  const html = Buffer.from("<head></head>");
  assert.equal(decodeBody(gzipSync(html), "gzip").toString(), "<head></head>");
  assert.equal(decodeBody(brotliCompressSync(html), "br").toString(), "<head></head>");
  assert.equal(decodeBody(html, undefined).toString(), "<head></head>");
  assert.equal(decodeBody(html, "zstd"), null);
});

test("rewriteLocation: child addresses map to the public host, everything else is unchanged", () => {
  const o = { publicHost: "abc.live.test", upstreamPort: 41005 };
  const cases = [
    ["http://127.0.0.1:41005/a?b=1#c", "https://abc.live.test/a?b=1#c"],
    ["http://localhost:41005/", "https://abc.live.test/"],
    ["http://[::1]:41005/x", "https://abc.live.test/x"],
    ["//127.0.0.1:41005/p", "https://abc.live.test/p"],
    ["ws://127.0.0.1:41005/hmr", "wss://abc.live.test/hmr"],
    ["http://127.0.0.1:41006/a", "http://127.0.0.1:41006/a"],
    ["http://127.0.0.1/a", "http://127.0.0.1/a"],
    ["https://example.com/a", "https://example.com/a"],
    ["/relative", "/relative"],
    ["relative/x", "relative/x"],
    ["javascript:alert(1)", "javascript:alert(1)"],
  ];
  for (const [input, want] of cases) assert.equal(rewriteLocation(input, o), want, input);
  const out = rewriteResponseHeaders({ location: "http://127.0.0.1:41005/z" }, ORIGIN, o);
  assert.equal(out.location, "https://abc.live.test/z");
});

test("request Origin: the public preview origin becomes the child origin; others pass", () => {
  const base = { host: "abc.live.test", upstreamPort: 41005 };
  assert.equal(rewriteRequestHeaders({ origin: "https://abc.live.test" }, base).origin, "http://127.0.0.1:41005");
  assert.equal(rewriteRequestHeaders({ origin: "https://abc.live.test" }, { ...base, keepUpgrade: true }).origin, "http://127.0.0.1:41005");
  assert.equal(rewriteRequestHeaders({ origin: "https://evil.example" }, base).origin, "https://evil.example");
  assert.equal(rewriteRequestHeaders({}, base).origin, undefined);
});
