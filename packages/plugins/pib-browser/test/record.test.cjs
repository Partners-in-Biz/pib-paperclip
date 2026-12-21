'use strict';
// open --record / close: webm -> mp4 in the evidence folder; ffmpeg failure keeps the webm.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EXIT } = require('../src/exit-codes.cjs');
const { createDispatcher } = require('../src/dispatch.cjs');
const { run } = require('../src/cli.cjs');
const { createFakeBrowser } = require('./fake-browser.cjs');

const sites = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sites.json'), 'utf8'));
const DASH = 'https://paperclip.partnersinbiz.online/PAR/dashboard';
const ID = 'pib:paperclip';
const req = (cmd, args) => ({ cmd, token: 'pcp_test_token_value', issue: 'PAR-3917', identity: ID, args });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pib-rec-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function harness(webm) {
  const fake = createFakeBrowser({ [DASH]: { text: 'New task' } });
  const { dispatch } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-3917', companyId: 'ca' } }),
    browser: { newContext: (o) => fake.newContext(o.record ? { ...o, record: webm } : o) },
    policy: { version: 1, agents: { a1: { identities: [ID] } }, identities: {} },
    sites, clock: () => new Date('2026-11-11T10:00:00Z'), errorLog: { record() {} }
  });
  return { dispatch, fake };
}

test('record off: close returns no video; on: close returns the webm', async () => {
  const webm = path.join(tmp, 'a.webm');
  const off = harness(webm);
  await off.dispatch(req('open'));
  assert.equal((await off.dispatch(req('close'))).data, undefined);
  const on = harness(webm);
  await on.dispatch(req('open', { record: true }));
  assert.equal(on.fake.lastContext()._opened.record, true);
  assert.deepEqual((await on.dispatch(req('close'))).data, { video: webm });
});

async function cliClose(webm, spawnSync, json) {
  const root = path.join(tmp, 'ev');
  let out = '', err = '';
  const code = await run(['close', '--identity', ID, '--issue', 'PAR-3917', '--step', 'demo', ...(json ? ['--json'] : [])],
    { PAPERCLIP_API_KEY: 'k', PIB_EVIDENCE_ROOT: root },
    { send: async () => ({ exit: 0, ok: true, data: { video: webm } }), now: () => new Date('2026-11-11T10:00:00Z'),
      spawnSync, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  return { code, out, err };
}

test('cli close: ffmpeg ok -> mp4 path printed, webm deleted, h264/faststart args', async () => {
  const webm = path.join(tmp, 'b.webm');
  fs.writeFileSync(webm, 'webm');
  let argv;
  const r = await cliClose(webm, (bin, a) => { argv = a; fs.writeFileSync(a[a.length - 1], 'mp4'); return { status: 0 }; }, true);
  const mp4 = path.join(tmp, 'ev', 'PAR-3917', 'PAR-3917-demo-20261111T100000.000Z.mp4');
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.out).path, mp4);
  assert.ok(fs.existsSync(mp4));
  assert.equal(fs.existsSync(webm), false);
  for (const a of ['libx264', 'yuv420p', '+faststart']) assert.ok(argv.includes(a), a);
});

test('cli close: ffmpeg failure keeps the webm, reports path and reason, exits non-zero', async () => {
  const webm = path.join(tmp, 'c.webm');
  fs.writeFileSync(webm, 'webm');
  const r = await cliClose(webm, (bin, a) => { fs.writeFileSync(a[a.length - 1], 'partial'); return { status: 1 }; }, true);
  assert.notEqual(r.code, 0);
  assert.equal(fs.existsSync(webm), true);
  assert.deepEqual(JSON.parse(r.out), { ok: false, webm, reason: 'ffmpeg_failed: exit 1' });
  assert.match(r.err, /webm kept/);
  const missing = await cliClose(webm, () => ({ error: Object.assign(new Error('x'), { code: 'ENOENT' }) }), false);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /ffmpeg_unavailable: ENOENT/);
  assert.equal(fs.existsSync(webm), true);
});

test('cli: --record is only for open', async () => {
  let err = '';
  const code = await run(['goto', '--identity', ID, '--issue', 'PAR-3917', '--url', 'https://x', '--record'], { PAPERCLIP_API_KEY: 'k' },
    { send: async () => ({ exit: 0, ok: true }), stderr: { write: (s) => { err += s; } } });
  assert.equal(code, 2);
});

test('driver: record passes recordVideo (viewport size) and close returns the webm; upload uses setInputFiles or the chooser', async () => {
  const { createPlaywrightBrowser } = require('../src/driver-playwright.cjs');
  const calls = [];
  let isInput = true;
  const loc = {
    evaluate: async () => isInput,
    setInputFiles: async (f) => calls.push(['setInputFiles', f]),
    click: async () => calls.push(['click'])
  };
  const page = {
    url: () => 'https://example.com', goto: async () => {}, on: () => {}, mainFrame: () => ({}),
    locator: () => loc,
    waitForEvent: async () => ({ setFiles: async (f) => calls.push(['setFiles', f]) }),
    video: () => ({ path: async () => '/tmp/x.webm' })
  };
  let opts;
  const context = { pages: () => [page], route: async () => {}, on: () => {}, close: async () => {} };
  const pw = { chromium: { launchPersistentContext: async (p, o) => { opts = o; return context; } } };
  const on = createPlaywrightBrowser({ playwright: pw, profileRoot: tmp, env: { PIB_BROWSER_RECORD_DIR: tmp } })
    .newContext({ origins: [], guard: () => true, identity: ID, viewport: { width: 800, height: 600 }, record: true });
  await on.upload('#f', '/u/a.png');
  isInput = false;
  await on.upload('#btn', '/u/b.png');
  assert.deepEqual(calls, [['setInputFiles', '/u/a.png'], ['click'], ['setFiles', '/u/b.png']]);
  assert.deepEqual(opts.recordVideo.size, { width: 800, height: 600 });
  assert.ok(opts.recordVideo.dir.startsWith(tmp));
  assert.deepEqual(await on.close(), { video: '/tmp/x.webm' });
  const off = createPlaywrightBrowser({ playwright: pw, profileRoot: tmp }).newContext({ origins: [], guard: () => true, identity: ID });
  await off.goto('https://example.com');
  assert.equal(opts.recordVideo, undefined);
  assert.equal(await off.close(), undefined);
});

test('defaults: record dir and upload root are shared paths (not /home, not tmpdir); record dir is 0770', () => {
  const { DEFAULT_RECORD_DIR, makeRecordDir } = require('../src/record.cjs');
  const { DEFAULT_UPLOAD_ROOT } = require('../src/upload-rules.cjs');
  for (const d of [DEFAULT_RECORD_DIR, DEFAULT_UPLOAD_ROOT]) {
    assert.ok(!d.startsWith('/home'), d);
    assert.ok(!d.startsWith(os.tmpdir() + path.sep) && d !== os.tmpdir(), d);
  }
  const base = path.join(tmp, 'rec-base');
  const dir = makeRecordDir({ env: { PIB_BROWSER_RECORD_DIR: base } });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o770);
  assert.equal(path.dirname(dir), base);
});

test('makeRecordDir sweeps stale pib-rec-* dirs only', () => {
  const { makeRecordDir } = require('../src/record.cjs');
  const base = path.join(tmp, 'sweep');
  fs.mkdirSync(base);
  const old = path.join(base, 'pib-rec-old');
  const other = path.join(base, 'keep-me');
  fs.mkdirSync(old); fs.mkdirSync(other);
  const past = new Date(Date.now() - 2 * 86400000);
  fs.utimesSync(old, past, past); fs.utimesSync(other, past, past);
  makeRecordDir({ env: { PIB_BROWSER_RECORD_DIR: base } });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(other), true);
});

test('cli close: refuses a non-webm path, reports ffmpeg stderr and timeout; empty rec dir removed on success', async () => {
  const f = path.join(tmp, 'secret.txt');
  fs.writeFileSync(f, 'x');
  const r = await cliClose(f, () => { throw new Error('must not run'); }, true);
  assert.notEqual(r.code, 0);
  assert.equal(JSON.parse(r.out).reason, 'not_a_webm');
  assert.equal(fs.existsSync(f), true);
  const w = path.join(tmp, 'd.webm');
  fs.writeFileSync(w, 'x');
  const e = await cliClose(w, () => ({ status: 1, stderr: 'a\nBad codec\n' }), true);
  assert.match(JSON.parse(e.out).reason, /exit 1 \(Bad codec\)/);
  const t = await cliClose(w, () => ({ error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) }), true);
  assert.equal(JSON.parse(t.out).reason, 'ffmpeg_failed: timeout');
  const dir = fs.mkdtempSync(path.join(tmp, 'pib-rec-'));
  const w2 = path.join(dir, 'v.webm');
  fs.writeFileSync(w2, 'x');
  await cliClose(w2, (b, a) => { fs.writeFileSync(a[a.length - 1], 'm'); return { status: 0 }; }, true);
  assert.equal(fs.existsSync(dir), false);
});
