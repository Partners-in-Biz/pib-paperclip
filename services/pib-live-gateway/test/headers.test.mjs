import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { rewriteRequestHeaders, rewriteResponseHeaders, stripFrameAncestors } from "../src/headers.mjs";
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
