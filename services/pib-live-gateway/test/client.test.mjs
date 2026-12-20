import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { buildClient } from "../src/inject.mjs";

const plain = (v) => JSON.parse(JSON.stringify(v));
const SRC = readFileSync(new URL("../client/live-client.js", import.meta.url), "utf8");
const PARENT = "https://paperclip.partnersinbiz.online";

function loadInternals() {
  const exp = { noAutoInit: true };
  const ctx = { __PIB_LIVE_EXPORT__: exp };
  ctx.globalThis = ctx;
  vm.runInNewContext(SRC, ctx);
  return exp;
}

function fakeEl(tag, { id = "", text = "", rect = [0, 0, 10, 10], parent = null, kids = [] } = {}) {
  const el = {
    nodeType: 1, tagName: tag.toUpperCase(), id, parentElement: parent, children: kids,
    childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
    getBoundingClientRect: () => ({ left: rect[0], top: rect[1], width: rect[2], height: rect[3] }),
  };
  kids.forEach((k) => (k.parentElement = el));
  return el;
}

function fakeWindow() {
  const posts = [];
  const listeners = { win: {}, doc: {} };
  const store = {};
  const timers = [];
  const parent = { postMessage: (m, o) => posts.push({ m, o }) };
  const body = fakeEl("body");
  const documentElement = { style: {}, appendChild() {} };
  const win = {
    parent, innerWidth: 390, innerHeight: 800,
    location: { href: "https://abc.live.example/page", reload: () => (win.reloads = (win.reloads || 0) + 1) },
    sessionStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => (store[k] = v) },
    setTimeout: (f, ms) => timers.push({ f, ms }) && timers.length,
    clearTimeout() {},
    addEventListener: (t, f) => (listeners.win[t] = f),
    document: {
      body, documentElement, readyState: "complete",
      createElement: () => ({ style: {}, setAttribute() {} }),
      addEventListener: (t, f) => (listeners.doc[t] = f),
    },
  };
  body.querySelectorAll = () => [];
  return { win, posts, listeners, body, store, timers };
}

function bootClient(parentOrigin = PARENT) {
  const w = fakeWindow();
  const exp = { noAutoInit: true };
  const ctx = { __PIB_LIVE_EXPORT__: exp };
  ctx.globalThis = ctx;
  vm.runInNewContext(SRC, ctx);
  exp.init(w.win, { parentOrigin }, exp);
  return { ...w, exp };
}

function scheduler() {
  const x = loadInternals();
  let t = 0;
  const timers = [];
  const reloads = [];
  const s = x.createReloadScheduler({
    now: () => t,
    setTimeout: (f, ms) => { const h = { f, at: t + ms, live: true }; timers.push(h); return h; },
    clearTimeout: (h) => { h.live = false; },
    reload: () => reloads.push(t),
  });
  const advance = (to) => {
    for (;;) {
      const next = timers.filter((h) => h.live && h.at <= to).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.live = false; t = next.at; next.f();
    }
    t = to;
  };
  return { s, advance, reloads, set: (v) => (t = v) };
}

test("debounce: a burst of changes reloads once, 1 s after the last change", () => {
  const { s, advance, reloads, set } = scheduler();
  s.fileChanged(); set(400); s.fileChanged(); set(800); s.fileChanged();
  advance(1700); assert.deepEqual(reloads, []);
  advance(1800); assert.deepEqual(reloads, [1800]);
});

test("rate limit: at most one reload per 3 s, the extra change is deferred not dropped", () => {
  const { s, advance, reloads, set } = scheduler();
  s.fileChanged(); advance(1000); assert.deepEqual(reloads, [1000]);
  set(1500); s.fileChanged(); advance(2500);
  assert.deepEqual(reloads, [1000], "debounce is over but 3 s have not passed");
  advance(4000); assert.deepEqual(reloads, [1000, 4000]);
  advance(20000); assert.equal(reloads.length, 2, "no spurious reloads");
});

test("signature/diff: text change and box change are reported, unchanged is not", () => {
  const x = loadInternals();
  const mk = (t1, rect2) => {
    const a = fakeEl("h1", { id: "title", text: t1 });
    const b = fakeEl("p", { text: "same", rect: rect2 });
    const c = fakeEl("p", { text: "same", rect: [0, 50, 10, 10] });
    fakeEl("div", { id: "root", kids: [a, b, c] });
    return [a, b, c];
  };
  const before = x.signature(mk("Hello", [0, 20, 10, 10]));
  assert.deepEqual(plain(x.diff(before, x.signature(mk("Hello", [0, 20, 10, 10])))), []);
  assert.deepEqual(plain(x.diff(before, x.signature(mk("Hello!", [0, 20, 10, 10])))), ["h1#title"]);
  assert.deepEqual(plain(x.diff(before, x.signature(mk("Hello", [0, 22, 10, 10])))), ["div#root > p:nth-of-type(1)"]);
});

test("cap: text only, control chars removed, 200 chars", () => {
  const x = loadInternals();
  assert.equal(x.cap("a".repeat(500)).length, 200);
  assert.equal(x.cap("<img src=x onerror=alert(1)>\n"), "<img src=x onerror=alert(1)> ");
  assert.equal(x.cap(undefined), "");
});

test("hostile page: forged postMessage from another origin or another window is ignored", () => {
  const c = bootClient();
  const evil = (over) => ({ origin: "https://evil.example", source: c.win.parent, data: { type: "pib-live:pin-mode", on: true }, ...over });
  c.listeners.win.message(evil());
  c.listeners.win.message(evil({ origin: PARENT, source: {} })); // right origin, wrong window
  c.listeners.win.message(evil({ origin: PARENT + ".evil.example" }));
  c.listeners.win.message({ origin: PARENT, source: c.win.parent, data: { type: "pib-live:other", on: true } });
  c.listeners.win.message({ origin: PARENT, source: c.win.parent, data: "pib-live:pin-mode" });
  const pin = fakeEl("button", { id: "b" });
  c.listeners.doc.click({ target: pin, preventDefault() { throw new Error("pin mode must be off"); }, stopPropagation() {} });
  assert.equal(c.posts.filter((p) => p.m.type === "pib-live:pin").length, 0);
});

test("pin mode from the real parent posts selector, rect, url, viewport, to the exact origin only", () => {
  const c = bootClient();
  c.listeners.win.message({ origin: PARENT, source: c.win.parent, data: { type: "pib-live:pin-mode", on: true } });
  const el = fakeEl("button", { id: `x"><script>alert(1)</script>${"y".repeat(400)}`, rect: [5, 6, 70, 30] });
  let prevented = false;
  c.listeners.doc.click({ target: el, preventDefault: () => (prevented = true), stopPropagation() {} });
  assert.ok(prevented, "the page click is swallowed in pin mode");
  const pins = c.posts.filter((p) => p.m.type === "pib-live:pin");
  assert.equal(pins.length, 1);
  const { m, o } = pins[0];
  assert.equal(o, PARENT);
  assert.ok(c.posts.every((p) => p.o === PARENT && p.o !== "*"));
  assert.ok(m.selector.length <= 200);
  assert.ok(m.selector.startsWith("button#x\"><script>"), "hostile selector kept as plain text");
  assert.deepEqual(plain(m.rect), { x: 5, y: 6, w: 70, h: 30 });
  assert.equal(m.url, "https://abc.live.example/page");
  assert.deepEqual(plain(m.viewport), { w: 390, h: 800 });
  // one pin per activation: pin mode ends after the click
  c.listeners.doc.click({ target: el, preventDefault() { throw new Error("off"); }, stopPropagation() {} });
});

test("file-changed from the parent schedules a reload; from anyone else it does not", () => {
  const c = bootClient();
  const before = c.timers.length;
  c.listeners.win.message({ origin: "https://evil.example", source: c.win.parent, data: { type: "pib-live:file-changed" } });
  assert.equal(c.timers.length, before, "forged file-changed schedules nothing");
  c.listeners.win.message({ origin: PARENT, source: c.win.parent, data: { type: "pib-live:file-changed" } });
  assert.equal(c.timers.length, before + 1);
  assert.equal(c.timers.at(-1).ms, 1000);
  c.timers.at(-1).f();
  assert.equal(c.win.reloads, 1);
});

test("buildClient puts the parent origin in front as JSON and serves the client source", () => {
  const js = buildClient(PARENT);
  assert.ok(js.startsWith(`globalThis.__PIB_LIVE_CONFIG__={"parentOrigin":"${PARENT}"};`));
  assert.ok(js.includes("pib-live:pin"));
  assert.ok(!js.includes("innerHTML"), "the client never writes HTML");
  assert.ok(!/postMessage\([^)]*"\*"/.test(js), "no wildcard target origin");
});
