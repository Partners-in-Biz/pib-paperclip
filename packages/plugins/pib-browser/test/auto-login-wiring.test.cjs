'use strict';
// PAR-16250 M1c: the login step wired into `open`, with every guard. Fake Chromium (fake-browser.cjs
// createLoginFakeBrowser), the real dispatcher, lease, hand-off windows, waiting list, state file, audit log
// and error log. Verification M1a-M1c in the plan; each test names its line.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { EXIT } = require('../src/exit-codes.cjs');
const { createDispatcher } = require('../src/dispatch.cjs');
const { createLease } = require('../src/lease.cjs');
const { createWaitingList } = require('../src/waiting.cjs');
const { createHandoff } = require('../src/handoff.cjs');
const { createErrorLog } = require('../src/errlog.cjs');
const { authenticate } = require('../src/auth.cjs');
const { listen, buildDaemon } = require('../src/daemon.cjs');
const { createLiveService, loadLiveConfig, SIGNATURE_HEADER } = require('../src/live.cjs');
const { run: cliRun } = require('../src/cli.cjs');
const {
  loadAutoLogin, createAutoLoginState, createAuditLog, createLoginStep, credentialPath, HOUR_MS, OUTCOMES
} = require('../src/auto-login.cjs');
const { createLoginFakeBrowser, FAKE_ORIGIN: ORIGIN } = require('./fake-browser.cjs');

const ID = 'pib:paperclip-qa';
const AGENT = 'a0000000-0000-4000-8000-000000000001';
const OTHER = 'a0000000-0000-4000-8000-000000000002';
const PW = 'right-password';
const USER_SEL = 'input[name=email]';
const PW_SEL = 'input[name=password]';
const RESTRICTED = { error: 'Not available for your access level', code: 'MEMBER_RESTRICTED' };
const SITE = {
  label: 'Paperclip QA', origins: [ORIGIN], loggedIn: { url: `${ORIGIN}/PAR/inbox`, expect: 'Inbox' },
  confirm: [], redact: [], destructive: { selectors: [], text: ['Sign out', 'Log out'] }
};
const ENTRY = (mode) => ({
  mode, loginUrl: `${ORIGIN}/auth`, signInPath: '/api/auth/sign-in/email',
  user: USER_SEL, password: PW_SEL, submit: 'button[type=submit]',
  privilegeProbe: { url: `${ORIGIN}/api/companies/c1/timeline`, status: 403, bodyEquals: RESTRICTED }
});
const T0 = Date.parse('2026-12-03T10:00:00.000Z');

const flush = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');

// Counts every stat-like and read-like call on a path under the credentials directory, whoever makes it.
function spyCredentials(t, credDir, onRead = () => {}) {
  const counts = { stat: 0, read: 0 };
  const wrap = (name, kind) => {
    const orig = fs[name];
    t.mock.method(fs, name, function (p, ...rest) {
      if (typeof p === 'string' && p.startsWith(credDir)) { counts[kind]++; if (kind === 'read') onRead(); }
      return orig.call(this, p, ...rest);
    });
  };
  for (const n of ['statSync', 'lstatSync', 'existsSync', 'accessSync', 'readdirSync']) wrap(n, 'stat');
  for (const n of ['readFileSync', 'openSync', 'createReadStream']) wrap(n, 'read');
  return { counts, reset: () => { counts.stat = 0; counts.read = 0; } };
}

// mode: 'enforce' | 'observe' | 'off' | null (no autoLogin key). withStep: false builds the dispatcher without
// the login step at all (the base commit's behaviour).
function harness(t, opts = {}) {
  const { mode = 'enforce', withStep = true, credential = { user: 'qa@partnersinbiz.online', password: PW }, statePre, stateFs, handoff } = opts;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pib-autologin-wiring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credDir = path.join(dir, 'credentials');
  fs.mkdirSync(credDir);
  const fb = createLoginFakeBrowser({ password: PW });
  const cred = spyCredentials(t, credDir, () => fb.s.events.push(['cred.read']));
  if (credential) fs.writeFileSync(credentialPath(credDir, ID), typeof credential === 'string' ? credential : JSON.stringify(credential));
  cred.reset();
  const stateFile = path.join(dir, 'autologin.json');
  if (statePre !== undefined) fs.writeFileSync(stateFile, typeof statePre === 'string' ? statePre : JSON.stringify(statePre));
  const auditPath = path.join(dir, 'autologin-audit.log');
  const errPath = path.join(dir, 'errors.log');
  const journal = [];
  const logger = (l) => journal.push(String(l));
  const sites = { sites: { 'paperclip-qa': SITE }, ...(mode ? { autoLogin: { [ID]: ENTRY(mode) } } : {}) };
  const policy = { version: 1, agents: { [AGENT]: { identities: [ID] }, [OTHER]: { identities: [] } }, identities: {} };
  const entries = loadAutoLogin({ sites, policy, logger });
  const state = createAutoLoginState({ file: stateFile, fs: stateFs || fs, logger });
  const audit = createAuditLog({ path: auditPath, journal: logger });
  const step = withStep ? createLoginStep({ entries, state, audit, credentialsDir: credDir, logger }) : null;
  cred.reset(); // the start-time stat is counted in its own rows
  const lease = createLease({ logger });
  const waiting = createWaitingList({ file: path.join(dir, 'waiting.json'), logger });
  const d = createDispatcher({
    authenticate: async ({ token }) => ({ ok: true, agentId: token === 'other' ? OTHER : AGENT, companyId: 'c1', issue: { identifier: 'PAR-7' } }),
    browser: fb, policy, sites, lease, waiting,
    handoff: handoff || createHandoff({ dir: path.join(dir, 'no-flags'), lease }),
    handoffPollMs: 20,
    errorLog: createErrorLog({ path: errPath }),
    autoLogin: step
  });
  const send = (cmd, args = {}, token = 'tok') => d.dispatch({ cmd, token, issue: 'PAR-7', identity: ID, args });
  return {
    dir, credDir, cred, stateFile, auditPath, errPath, journal, fb, s: fb.s, sites, policy, entries, state, audit, step,
    lease, waiting, d, send,
    open: (args = {}, token) => send('open', args, token),
    readState: () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null),
    stateOf: () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).identities[ID] : undefined),
    audits: () => read(auditPath).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    typed: () => fb.s.events.filter((e) => e[0] === 'fill' || e[0] === 'click'),
    rows: () => waiting.list(ID).map(({ identity, issue, reason }) => ({ identity, issue, reason }))
  };
}

// Mock clock: ticks until the promise settles; answers the value and the virtual time it took.
function useClock(t) { t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 }); }
async function drive(t, promise, { stepMs = 50, maxMs = 120_000 } = {}) {
  let done = false;
  let value;
  let error;
  promise.then((v) => { done = true; value = v; }, (e) => { done = true; error = e; });
  const start = Date.now();
  for (let waited = 0; !done && waited <= maxMs; waited += stepMs) {
    await flush();
    if (!done) t.mock.timers.tick(stepMs);
  }
  await flush();
  if (!done) throw new Error('did not settle');
  if (error) throw error;
  return { value, elapsed: Date.now() - start };
}

const SESSION_EXPIRED = { exit: EXIT.SESSION_EXPIRED, ok: false, reason: 'session_expired' };
const nothingTyped = (h) => assert.deepEqual(h.typed(), [], 'nothing typed');

// ---------------------------------------------------------------------------------------------------------
// Switched off

test('switched off: no autoLogin key (with or without the step) and mode off answer and record as the base', async (t) => {
  const runs = [];
  for (const o of [{ mode: null, withStep: false }, { mode: null }, { mode: 'off' }]) {
    const h = harness(t, o);
    const r = await h.open();
    runs.push({
      r, rows: h.rows(),
      events: h.s.events.map((e) => (e[0] === 'goto' ? [e[0], e[1], e[2]] : e)),
      ctxOpts: Object.keys(h.s.contexts[0].opts).sort(),
      files: [fs.existsSync(h.stateFile), fs.existsSync(h.auditPath)],
      cred: { ...h.cred.counts },
      status: h.step ? h.step.status() : null
    });
  }
  const [base, ...rest] = runs;
  assert.deepEqual(base.r, SESSION_EXPIRED);
  assert.deepEqual(base.rows, [{ identity: ID, issue: 'PAR-7', reason: 'session_expired' }]);
  assert.deepEqual(base.events, [['newContext', ID], ['goto', SITE.loggedIn.url, undefined], ['hasText'], ['close']]);
  assert.deepEqual(base.ctxOpts, ['guard', 'identity', 'origins'], 'no login tools on the context');
  for (const r of rest) {
    assert.deepEqual(r.r, base.r);
    assert.deepEqual(r.rows, base.rows);
    assert.deepEqual(r.events, base.events);
    assert.deepEqual(r.ctxOpts, base.ctxOpts);
    assert.deepEqual(r.files, [false, false], 'no state file, no audit line');
    assert.deepEqual(r.cred, { stat: 0, read: 0 });
  }
  assert.equal(rest[0].status, null, '/status leaves the field out with no key');
});

test('enforce with no credential file behaves as off (gate 1, checked at start)', async (t) => {
  const h = harness(t, { credential: null });
  assert.deepEqual(await h.open(), SESSION_EXPIRED);
  assert.ok(!h.s.events.some((e) => e[0] === 'inspect'));
  assert.equal(h.s.contexts[0].opts.loginTools, undefined);
  assert.ok(h.journal.some((l) => l.includes('autoLogin pib:paperclip-qa off: no credential')));
  assert.equal(h.step.status()[0].credential, false);
});

// ---------------------------------------------------------------------------------------------------------
// Order of one attempt

test('steps 1-14 run in this order and hand over a logged-in session', async (t) => {
  const h = harness(t);
  const ev = h.s.events;
  const wrap = (obj, name, label) => { const o = obj[name].bind(obj); obj[name] = (...a) => { ev.push([label]); return o(...a); }; };
  for (const m of ['check', 'acquire', 'recordAttempt', 'recordOutcome']) wrap(h.state, m, `state.${m}`);
  wrap(h.lease, 'busy', 'lease.busy');
  wrap(h.d.handoffs, 'isOpen', 'handoffs.isOpen');
  wrap(h.d.loginInFlight, 'set', 'inflight.set');
  wrap(h.d.sessions, 'set', 'sessions.set');

  assert.deepEqual(await h.open(), { exit: EXIT.DONE, ok: true });
  const label = (e) => (e[0] === 'wait' || e[0] === 'inspect' ? `${e[0]}:${e[1]}` : e[0] === 'fill' ? `fill:${e[1] === USER_SEL ? 'user' : 'password'}` : e[0]);
  assert.deepEqual(ev.map(label), [
    'lease.busy', 'handoffs.isOpen', // top of the command, as before
    'newContext', 'goto', 'wait:decision',
    'state.check', // 3-4
    'inspect:form', // 5 (6 reads only the clock)
    'lease.busy', 'handoffs.isOpen', 'state.acquire', 'inflight.set', // 7-8
    'state.recordAttempt', // 9
    'lease.busy', 'handoffs.isOpen', // 10
    'cred.read', 'fill:user', 'fill:password', 'click', // 11
    'wait:poll', // 12
    'fetch', // 13
    'clearNet', 'sessions.set', // 14
    'state.recordOutcome'
  ]);
  const ctx = h.s.contexts[0];
  assert.equal(ctx.opts.loginTools, true);
  assert.equal(ctx.opts.disablePasswordSaving, true);
  assert.equal(h.d.sessions.get(`${AGENT}|${ID}`).ctx, ctx);
  assert.equal(ctx.isClosed(), false);
  assert.equal(h.d.loginInFlight.size, 0);
  assert.deepEqual(ev.filter((e) => e[0] === 'fill').map((e) => e[1]), [USER_SEL, PW_SEL]);
  assert.equal(ev.find((e) => e[0] === 'fetch')[1], `${ORIGIN}/api/companies/c1/timeline`);
  assert.deepEqual((await h.send('net')).data.entries, [], 'network log cleared before hand-over');
  const st = h.stateOf();
  assert.equal(st.attempts.length, 1);
  assert.equal(st.lastOutcome, 'logged_in');
  assert.equal(st.stopped, null);
  assert.deepEqual(h.audits().map((a) => [a.identity, a.issue, a.agent, a.mode, a.outcome]), [[ID, 'PAR-7', AGENT, 'enforce', 'logged_in']]);
  assert.deepEqual(h.rows(), [], 'no waiting row');
  assert.equal(h.cred.counts.read, 1);
});

test('a logged-in profile needs no attempt; the decision comes from the early login-page check', async (t) => {
  const h = harness(t);
  h.fb.profile(ID).loggedIn = true;
  assert.deepEqual(await h.open(), { exit: EXIT.DONE, ok: true });
  assert.ok(!h.s.events.some((e) => e[0] === 'inspect' || e[0] === 'fill'));
  assert.equal(h.cred.counts.read, 0);
  assert.equal(h.readState(), null);
});

// ---------------------------------------------------------------------------------------------------------
// Never attempts (Verification M1c, one test each)

test('never: an open with probe: true (and the CLI probe sets it)', async (t) => {
  const h = harness(t);
  assert.deepEqual(await h.open({ probe: true }), SESSION_EXPIRED);
  nothingTyped(h);
  assert.equal(h.readState(), null, 'no attempt recorded');
  assert.deepEqual(h.audits().map((a) => a.outcome), ['probe']);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });

  const sent = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pib-probe-flag-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const out = { write: () => {} };
  await cliRun(['probe', '--all', '--issue', 'PAR-7', '--identities', ID], { PAPERCLIP_API_KEY: 'k', PIB_BROWSER_STATUS: path.join(tmp, 's.json') }, {
    stdout: out, stderr: out, send: async (req) => { sent.push(req); return { exit: 6, ok: false, reason: 'session_expired' }; }
  });
  assert.deepEqual(sent.find((r) => r.cmd === 'open').args, { probe: true });
});

test('never: handoff-open', async (t) => {
  const h = harness(t, { handoff: { isActive: () => true } });
  const r = await h.d.dispatch({ cmd: 'handoff-open', identity: ID });
  assert.equal(r.ok, true);
  await h.d.handoffs.close(ID);
  nothingTyped(h);
  assert.ok(!h.s.events.some((e) => e[0] === 'inspect'));
  assert.equal(h.readState(), null);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
});

test('never: /release and checkSession', async (t) => {
  const h = harness(t);
  assert.deepEqual(await h.d.release(ID), { ok: false, reason: 'session_expired' });
  assert.deepEqual(await h.d.checkSession(ID), { ok: false, reason: 'session_expired' });
  nothingTyped(h);
  assert.ok(!h.s.events.some((e) => e[0] === 'inspect'));
  assert.equal(h.readState(), null);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
});

test('never: an open by an agent the policy does not give the identity', async (t) => {
  const h = harness(t);
  const r = await h.open({}, 'other');
  assert.equal(r.ok, false);
  assert.equal(r.exit, EXIT.REFUSED_BY_POLICY);
  assert.deepEqual(h.s.events, [], 'no browser at all');
  assert.equal(h.readState(), null);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
});

test('never: an open while a person holds the screen', async (t) => {
  const h = harness(t);
  h.lease.start(ID, 'user-1');
  assert.deepEqual(await h.open(), { exit: EXIT.NO_BROWSER, ok: false, reason: 'handoff_open' });
  h.lease.end('test');
  assert.deepEqual(h.s.events, []);
  assert.equal(h.readState(), null);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
});

test('never: mode observe (an audit line, nothing typed, nothing recorded, no credential touched)', async (t) => {
  const h = harness(t, { mode: 'observe' });
  assert.deepEqual(await h.open(), SESSION_EXPIRED);
  assert.deepEqual(h.rows(), [{ identity: ID, issue: 'PAR-7', reason: 'session_expired' }]);
  nothingTyped(h);
  assert.equal(h.readState(), null);
  assert.deepEqual(h.audits().map((a) => [a.mode, a.outcome]), [['observe', 'would_attempt']]);
  assert.equal(h.s.contexts[0].opts.loginTools, true);
  assert.equal(h.s.contexts[0].opts.disablePasswordSaving, false);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
  assert.deepEqual(h.step.status(), [{ identity: ID, mode: 'observe', lastOutcome: null, lastAt: null, stopped: null }]);
});

test('never: a take-over that starts during the wait (the step 7 re-check)', async (t) => {
  const h = harness(t);
  h.s.hooks.inspectLoginForm = async () => { h.lease.start(ID, 'user-1'); return JSON.parse(JSON.stringify(h.s.form)); };
  assert.deepEqual(await h.open(), { exit: EXIT.NO_BROWSER, ok: false, reason: 'handoff_open' });
  h.lease.end('test');
  nothingTyped(h);
  assert.equal(h.readState(), null, 'nothing recorded');
  assert.equal(h.s.contexts[0].isClosed(), true);
  assert.deepEqual(h.rows(), [{ identity: ID, issue: 'PAR-7', reason: 'handoff_open' }]);
  assert.deepEqual(h.audits().map((a) => a.outcome), ['screen_held']);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
});

test('never: a handoffs.start arriving after step 8 answers login_in_progress (same tick as the step 7 check)', async (t) => {
  const h = harness(t, { handoff: { isActive: () => true } });
  const answers = [];
  let busyCalls = 0;
  const busy = h.lease.busy.bind(h.lease);
  h.lease.busy = () => {
    busyCalls++;
    // Call 2 is step 7. A start queued right after it runs only once the synchronous block (step 8) is done.
    if (busyCalls === 2) queueMicrotask(() => { answers.push(h.d.handoffs.start(ID)); });
    return busy();
  };
  h.s.hooks.fill = async (ctx, sel) => { if (sel === USER_SEL) answers.push(h.d.dispatch({ cmd: 'handoff-open', identity: ID })); };
  assert.deepEqual(await h.open(), { exit: EXIT.DONE, ok: true });
  const got = await Promise.all(answers);
  assert.deepEqual(got, [
    { exit: EXIT.NO_BROWSER, ok: false, reason: 'login_in_progress' },
    { exit: EXIT.NO_BROWSER, ok: false, reason: 'login_in_progress' }
  ]);
  assert.equal(h.d.handoffs.isOpen(ID), false, 'no window was reserved');
  // A second open during the attempt is refused the same way, before a context is made.
});

test('a second open on the identity during an attempt answers login_in_progress without a context', async (t) => {
  const h = harness(t);
  let second;
  h.s.hooks.fill = async (ctx, sel) => { if (sel === USER_SEL) second = await h.open(); };
  assert.deepEqual(await h.open(), { exit: EXIT.DONE, ok: true });
  assert.deepEqual(second, { exit: EXIT.NO_BROWSER, ok: false, reason: 'login_in_progress' });
  assert.equal(h.s.events.filter((e) => e[0] === 'newContext').length, 1);
});

test('never: a /release arriving after step 9 ends the attempt at step 10; checkSession opens the profile after', async (t) => {
  const h = harness(t);
  let rel;
  const rec = h.state.recordAttempt.bind(h.state);
  h.state.recordAttempt = (id) => { const r = rec(id); rel = h.d.release(ID); return r; };
  assert.deepEqual(await h.open(), { exit: EXIT.NO_BROWSER, ok: false, reason: 'handoff_open' });
  assert.deepEqual(await rel, { ok: false, reason: 'session_expired' });
  nothingTyped(h);
  assert.equal(h.cred.counts.read, 0, 'credential never read');
  const kinds = h.s.events.map((e) => e[0]);
  const firstClose = kinds.indexOf('close');
  const secondNew = kinds.indexOf('newContext', 1);
  assert.ok(firstClose > -1 && secondNew > firstClose, `attempt context closed (${firstClose}) before the check opened the profile (${secondNew})`);
  const st = h.stateOf();
  assert.equal(st.attempts.length, 1, 'the attempt stays recorded and counts');
  assert.equal(st.lastOutcome, 'handoff_open');
  assert.equal(st.stopped, null);
  assert.deepEqual(h.rows(), [{ identity: ID, issue: 'PAR-7', reason: 'handoff_open' }]);
});

// The live service: /status, /waiting/clear and the take-over 409, signed like the core server does.
function sign(privateKey, fields) {
  const st = { v: 1, pluginKey: 'partnersinbiz.cockpit', userId: 'user-1', ts: Date.now(), nonce: crypto.randomBytes(16).toString('base64url'), ...fields };
  const body = Buffer.from(JSON.stringify(st)).toString('base64url');
  return `${body}.${crypto.sign(null, Buffer.from(body), privateKey).toString('base64url')}`;
}
async function liveSetup(t, h) {
  const sock = path.join(h.dir, 'live.sock');
  const keys = crypto.generateKeyPairSync('ed25519');
  const fetch = async () => ({ ok: true, json: async () => ({ algorithm: 'Ed25519', header: SIGNATURE_HEADER, publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() }) });
  const config = { ...loadLiveConfig({ PIB_BROWSER_LIVE_SOCKET: sock, PIB_BROWSER_X11VNC: '/bin/false' }), tmpDir: h.dir };
  const logs = [];
  const live = createLiveService({
    config, apiBase: 'http://127.0.0.1:3100', fetch, logger: (l) => logs.push(l), agentIdentities: () => [],
    takeover: { lease: h.lease, waiting: h.waiting, open: (id) => h.d.handoffs.start(id), release: h.d.release, canStart: h.d.canStart },
    autoLoginStatus: () => (h.step ? h.step.status() : null)
  });
  await listen(live.server, sock, 0o660);
  t.after(() => live.close());
  const control = (identity) => new Promise((resolve) => {
    const p = `/stream?mode=control&identity=${encodeURIComponent(identity)}`;
    const ws = new WebSocket(`ws+unix://${sock}:${p}`, { headers: { [SIGNATURE_HEADER]: sign(keys.privateKey, { socket: sock, path: p }) } });
    ws.on('open', () => { ws.terminate(); resolve({ status: 101 }); });
    ws.on('unexpected-response', (req, res) => resolve({ status: res.statusCode }));
    ws.on('error', () => resolve({ error: true }));
  });
  const request = (method, p, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, path: p, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
      const c = [];
      res.on('data', (d) => c.push(d));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(c).toString() || 'null') }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  return { live, logs, control, request };
}

test('never: GET /status (stats the credential, never reads it) and POST /waiting/clear', async (t) => {
  const h = harness(t);
  const L = await liveSetup(t, h);
  await h.open({ probe: true }); // leaves a waiting row
  h.cred.reset();
  const st = await L.request('GET', '/status');
  assert.deepEqual(st.json.autoLogin, [{ identity: ID, mode: 'enforce', lastOutcome: null, lastAt: null, stopped: null, credential: true }]);
  assert.deepEqual(h.cred.counts, { stat: 1, read: 0 });
  h.cred.reset();
  const cl = await L.request('POST', '/waiting/clear', { identity: ID, issues: ['PAR-7'] });
  assert.deepEqual(cl.json, { ok: true, removed: 1 });
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
  nothingTyped(h);
  assert.equal(h.readState(), null);
});

test('never: a live take-over arriving after step 8 gets 409 and the lease is never started', async (t) => {
  const h = harness(t);
  const L = await liveSetup(t, h);
  let during;
  h.s.hooks.fill = async (ctx, sel) => {
    if (sel !== USER_SEL) return;
    const r = await L.control(ID);
    during = { status: r.status, lease: h.lease.status(), current: h.lease.current() };
  };
  assert.deepEqual(await h.open(), { exit: EXIT.DONE, ok: true });
  assert.deepEqual(during, { status: 409, lease: null, current: null });
  assert.equal(h.lease.status(), null, 'no lease started or ended');
  assert.ok(L.logs.includes('pib-browser live: stream refused (login_in_progress)'));
});

// ---------------------------------------------------------------------------------------------------------
// Credential table, with a file-system spy on the credentials directory

test('credential table: stat and read per path', async (t) => {
  const recent = (ms) => new Date(Date.now() - ms).toISOString();
  const rows = [
    { name: 'daemon start, enforce', mode: 'enforce', atStart: true, want: { stat: 1, read: 0 } },
    { name: 'daemon start, observe', mode: 'observe', atStart: true, want: { stat: 0, read: 0 } },
    { name: 'daemon start, off', mode: 'off', atStart: true, want: { stat: 0, read: 0 } },
    { name: 'GET /status', act: (h) => h.step.status(), want: { stat: 1, read: 0 } },
    { name: 'mode off, expired open', mode: 'off', act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'mode observe, expired open', mode: 'observe', act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, probe', act: (h) => h.open({ probe: true }), want: { stat: 0, read: 0 } },
    { name: 'enforce, screen held at step 7', setup: (h) => { h.s.hooks.inspectLoginForm = async () => { h.lease.start(ID, 'u'); return h.s.form; }; }, act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, state unreadable', stateFs: { ...fs, readFileSync: (f, ...r) => { if (String(f).endsWith('autologin.json')) throw Object.assign(new Error('x'), { code: 'EACCES' }); return fs.readFileSync(f, ...r); } }, act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, state corrupt', statePre: '{not json', act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, hourly limit', statePre: () => ({ v: 1, identities: { [ID]: { attempts: [recent(10 * 60_000)], lastOutcome: 'server_error', lastAt: recent(10 * 60_000), stopped: null } } }), act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, weekly limit', statePre: () => ({ v: 1, identities: { [ID]: { attempts: [recent(2 * HOUR_MS), recent(30 * HOUR_MS), recent(50 * HOUR_MS)], stopped: null } } }), act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, stop mark', statePre: () => ({ v: 1, identities: { [ID]: { attempts: [], stopped: { reason: 'rejected', at: recent(HOUR_MS) } } } }), act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, wrong page', setup: (h) => { h.s.landing = `${ORIGIN}/elsewhere`; h.s.hooks.waitLoginOrLoggedIn = async () => ({ state: 'timeout' }); }, act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, wrong fields', setup: (h) => { h.s.form.fields.submit.count = 0; }, act: (h) => h.open(), want: { stat: 0, read: 0 } },
    { name: 'enforce, recorded, step 10 passed', act: (h) => h.open(), want: { stat: 0, read: 1 } },
    { name: '/release', act: (h) => h.d.release(ID), want: { stat: 0, read: 0 } },
    { name: 'checkSession', act: (h) => h.d.checkSession(ID), want: { stat: 0, read: 0 } },
    { name: 'handoff-open', handoff: { isActive: () => true }, act: async (h) => { await h.d.dispatch({ cmd: 'handoff-open', identity: ID }); await h.d.handoffs.close(ID); }, want: { stat: 0, read: 0 } }
  ];
  for (const row of rows) {
    await t.test(row.name, async (tt) => {
      const h = harness(tt, {
        mode: row.mode || 'enforce', stateFs: row.stateFs, handoff: row.handoff,
        statePre: typeof row.statePre === 'function' ? row.statePre() : row.statePre
      });
      if (row.atStart) {
        // The harness resets the counters after writing the file; build the step again to count its start.
        createLoginStep({ entries: h.entries, state: h.state, audit: h.audit, credentialsDir: h.credDir });
      } else {
        if (row.setup) row.setup(h);
        await row.act(h);
        if (h.lease.current()) h.lease.end('test');
        if (row.want.read === 0) nothingTyped(h);
      }
      assert.deepEqual(h.cred.counts, row.want);
    });
  }
});

test('no time: an expired open whose decision lands with under 32 s left types nothing and reads nothing', async (t) => {
  useClock(t);
  const h = harness(t);
  h.s.hooks.goto = async (ctx, url, o) => {
    await new Promise((r) => setTimeout(r, 19_000));
    h.s.hooks.goto = null;
    return ctx.goto(url, o);
  };
  const { value } = await drive(t, h.open());
  assert.deepEqual(value, SESSION_EXPIRED);
  nothingTyped(h);
  assert.deepEqual(h.cred.counts, { stat: 0, read: 0 });
  const st = h.stateOf();
  assert.equal(st.lastOutcome, 'no_time');
  assert.equal(st.attempts.length, 1, 'counts toward the limit');
  assert.equal(st.stopped, null);
});

// ---------------------------------------------------------------------------------------------------------
// Privilege check: fails closed

const PRIVILEGE_FAILS = [
  ['200', { status: 200, body: '{"items":[]}', truncated: false }],
  ['500', { status: 500, body: '{"error":"internal"}', truncated: false }],
  ['redirect', { status: 0, body: '', truncated: false, error: 'redirect' }],
  ['empty body', { status: 403, body: '', truncated: false }],
  ['wrong code', { status: 403, body: JSON.stringify({ ...RESTRICTED, code: 'FORBIDDEN' }), truncated: false }],
  ['timeout (driver)', { status: 0, body: '', truncated: false, error: 'timeout' }],
  ['timeout (hung)', 'hang']
];
for (const [name, answer] of PRIVILEGE_FAILS) {
  test(`privilege check ${name}: privilege_unconfirmed, closed, never in the map, cookies cleared, stopped`, async (t) => {
    useClock(t);
    const h = harness(t);
    if (answer === 'hang') h.s.hooks.fetchFromPage = () => new Promise(() => {});
    else h.s.privilege = answer;
    const sets = [];
    const set = h.d.sessions.set.bind(h.d.sessions);
    h.d.sessions.set = (...a) => { sets.push(a[0]); return set(...a); };
    const { value, elapsed } = await drive(t, h.open());
    assert.deepEqual(value, SESSION_EXPIRED);
    assert.ok(elapsed <= 50_000);
    assert.deepEqual(sets, [], 'never in the session map');
    assert.equal(h.d.sessions.size, 0);
    const kinds = h.s.events.map((e) => e[0]);
    assert.ok(kinds.indexOf('clearCookies') > -1 && kinds.indexOf('clearCookies') < kinds.lastIndexOf('close'), 'cookies cleared, then closed');
    assert.equal(h.s.contexts[0].isClosed(), name === 'timeout (hung)' ? true : true);
    assert.equal(h.fb.profile(ID).loggedIn, false);
    assert.deepEqual(h.stateOf().stopped?.reason, 'privilege_unconfirmed');
    assert.deepEqual(h.audits().map((a) => a.outcome), ['privilege_unconfirmed']);
    // A person logging in later does not clear this mark: root only.
    h.fb.profile(ID).loggedIn = true;
    await drive(t, h.open());
    assert.equal(h.stateOf().stopped?.reason, 'privilege_unconfirmed');
  });
}

// ---------------------------------------------------------------------------------------------------------
// Page checks: nothing typed

const PAGE_FAILS = [
  ['wrong final URL', (h) => { h.s.landing = `${ORIGIN}/sign-in`; h.s.hooks.waitLoginOrLoggedIn = async (ctx, o) => (o.loginUrl ? { state: 'timeout' } : { state: 'timeout' }); }],
  ['two password fields', (h) => { h.s.form.passwordFields = 2; }],
  ['password selector matches two', (h) => { h.s.form.fields.password.count = 2; }],
  ['password field is not type=password', (h) => { h.s.form.fields.password.type = 'text'; }],
  ['cross-origin form action', (h) => { h.s.form.formAction = 'https://evil.example/collect'; h.s.form.formActionSameOrigin = false; }],
  ['one-time-code field', (h) => { h.s.form.oneTimeCode = true; }],
  ['CAPTCHA frame', (h) => { h.s.form.captcha = true; }]
];
for (const [name, setup] of PAGE_FAILS) {
  test(`page check ${name}: form_not_found, nothing typed, credential not read`, async (t) => {
    const h = harness(t);
    setup(h);
    assert.deepEqual(await h.open(), SESSION_EXPIRED);
    nothingTyped(h);
    assert.equal(h.cred.counts.read, 0);
    const st = h.stateOf();
    assert.equal(st.lastOutcome, 'form_not_found');
    assert.equal(st.attempts.length, 1);
    assert.equal(st.stopped, null);
    assert.deepEqual(h.rows(), [{ identity: ID, issue: 'PAR-7', reason: 'session_expired' }]);
  });
}

// ---------------------------------------------------------------------------------------------------------
// Outcome table rows through `open`

const OUTCOME_ROWS = [
  ['rejected 401', { status: 401, loggedIn: false }, 'rejected'],
  ['rejected 403', { status: 403, loggedIn: false }, 'rejected'],
  ['rejected 429', { status: 429, loggedIn: false }, 'rejected'],
  ['challenge after submit', { status: 200, loggedIn: false, challenge: true }, 'challenge'],
  ['2xx and no logged-in text', { status: 200, loggedIn: false }, 'unexpected_page'],
  ['server error 502', { status: 502, loggedIn: false }, 'server_error'],
  ['no response', { status: null, loggedIn: false }, 'timeout']
];
for (const [name, afterSubmit, outcome] of OUTCOME_ROWS) {
  test(`outcome ${name}: ${outcome}, stop mark ${OUTCOMES[outcome].stops ? 'set' : 'not set'}`, async (t) => {
    useClock(t);
    const h = harness(t);
    h.s.afterSubmit = afterSubmit;
    const { value, elapsed } = await drive(t, h.open());
    assert.deepEqual(value, SESSION_EXPIRED);
    assert.ok(elapsed <= 50_000, `answered in ${elapsed} ms`);
    const st = h.stateOf();
    assert.equal(st.lastOutcome, outcome);
    assert.equal(Boolean(st.stopped), OUTCOMES[outcome].stops);
    assert.equal(st.attempts.length, 1);
    assert.equal(h.s.contexts[0].isClosed(), true);
    assert.equal(h.d.sessions.size, 0);
    assert.ok(!h.s.events.some((e) => e[0] === 'fetch'), 'no privilege check without a logged-in page');
    assert.deepEqual(h.rows(), [{ identity: ID, issue: 'PAR-7', reason: 'session_expired' }]);
  });
}

test('wrong password: rejected stops the identity; a second open makes no attempt', async (t) => {
  useClock(t);
  const h = harness(t, { credential: { user: 'qa@partnersinbiz.online', password: 'wrong' } });
  h.s.afterSubmit = { status: 401, loggedIn: false };
  await drive(t, h.open());
  h.cred.reset();
  const before = h.typed().length;
  assert.deepEqual((await drive(t, h.open())).value, SESSION_EXPIRED);
  assert.equal(h.typed().length, before);
  assert.equal(h.cred.counts.read, 0);
  assert.deepEqual(h.audits().map((a) => a.outcome), ['rejected', 'stopped']);
});

// ---------------------------------------------------------------------------------------------------------
// State

test('state: read throws, corrupt JSON -> no attempt; write throws -> no typing', async (t) => {
  const failRead = { ...fs, readFileSync: (f, ...r) => { if (String(f).endsWith('autologin.json')) throw Object.assign(new Error('x'), { code: 'EACCES' }); return fs.readFileSync(f, ...r); } };
  const failWrite = { ...fs, writeFileSync: (f, ...r) => { if (String(f).includes('autologin.json')) throw Object.assign(new Error('x'), { code: 'EROFS' }); return fs.writeFileSync(f, ...r); } };
  for (const [name, o, word] of [['read throws', { stateFs: failRead }, 'state_unreadable'], ['corrupt', { statePre: '[1,2' }, 'state_corrupt'], ['write throws', { stateFs: failWrite }, 'state_write_failed']]) {
    await t.test(name, async (tt) => {
      const h = harness(tt, o);
      assert.deepEqual(await h.open(), SESSION_EXPIRED);
      nothingTyped(h);
      assert.equal(h.cred.counts.read, 0);
      assert.equal(h.d.loginInFlight.size, 0);
      assert.equal(h.s.contexts[0].isClosed(), true);
      assert.deepEqual(h.audits().map((a) => a.outcome), [word]);
    });
  }
});

test('state: a second attempt inside the hour and a fourth inside 7 days are refused', async (t) => {
  useClock(t);
  const h = harness(t);
  h.s.afterSubmit = { status: 502, loggedIn: false };
  await drive(t, h.open());
  const typed = h.typed().length;
  await drive(t, h.open());
  assert.equal(h.typed().length, typed, 'no typing inside the hour');
  assert.equal(h.audits().at(-1).outcome, 'hourly_limit');

  const week = harness(t, { statePre: { v: 1, identities: { [ID]: { attempts: [2, 30, 50].map((hrs) => new Date(Date.now() - hrs * HOUR_MS).toISOString()), stopped: null } } } });
  await drive(t, week.open());
  nothingTyped(week);
  assert.equal(week.audits().at(-1).outcome, 'weekly_limit');
});

test('state: a person logging in clears the stop mark and keeps the attempt times', async (t) => {
  useClock(t);
  const h = harness(t);
  h.s.afterSubmit = { status: 401, loggedIn: false };
  await drive(t, h.open());
  assert.equal(h.stateOf().stopped.reason, 'rejected');
  h.fb.profile(ID).loggedIn = true; // a person logged in through take-over
  assert.deepEqual((await drive(t, h.open())).value, { exit: EXIT.DONE, ok: true });
  const st = h.stateOf();
  assert.equal(st.stopped, null);
  assert.equal(st.attempts.length, 1);
});

test('an unreadable credential after the attempt is recorded: nothing typed, context closed, identity stopped', async (t) => {
  const h = harness(t, { credential: '{"user":"qa"}' });
  assert.deepEqual(await h.open(), SESSION_EXPIRED);
  nothingTyped(h);
  assert.equal(h.cred.counts.read, 1);
  assert.equal(h.s.contexts[0].isClosed(), true);
  assert.equal(h.d.loginInFlight.size, 0);
  assert.equal(h.stateOf().stopped.reason, 'unexpected_page');
  assert.ok(h.journal.includes('pib-browser: autoLogin pib:paperclip-qa credential unreadable'));
});

test('a fault inside the step after step 8 closes the context and releases the guard', async (t) => {
  const h = harness(t);
  h.d.sessions.set = () => { throw new Error('boom'); };
  assert.deepEqual(await h.open(), SESSION_EXPIRED);
  assert.equal(h.s.contexts[0].isClosed(), true);
  assert.equal(h.d.loginInFlight.size, 0);
  assert.equal(h.stateOf().lastOutcome, 'unexpected_page');
  assert.equal(h.state.busy(), false, 'the daemon-wide attempt slot is free');
});

// ---------------------------------------------------------------------------------------------------------
// Canary tests: the password never leaves the login step

function capture(t) {
  const chunks = [];
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write;
    stream.write = function (c, ...rest) { chunks.push(String(c)); return orig.call(this, c, ...rest); };
    t.after(() => { stream.write = orig; });
  }
  for (const m of ['log', 'error', 'warn', 'info']) t.mock.method(console, m, (...a) => { chunks.push(a.map(String).join(' ')); });
  const unhandled = [];
  const onU = (r) => unhandled.push(r);
  process.on('unhandledRejection', onU);
  t.after(() => process.off('unhandledRejection', onU));
  return { text: () => chunks.join('\n'), unhandled };
}

async function assertNoCanary(t, h, canary, answers, out) {
  h.fb.profile(ID).loggedIn = true; // a person logs in later; the agent works on
  const again = await h.open();
  assert.deepEqual(again, { exit: EXIT.DONE, ok: true });
  const net = await h.send('net');
  const shot = await h.send('shot');
  assert.equal(shot.ok, true);
  const everything = [
    ...answers.map((a) => JSON.stringify(a)), JSON.stringify(again), JSON.stringify(net), JSON.stringify(shot),
    read(h.errPath), read(h.auditPath), read(h.stateFile), JSON.stringify(h.waiting.list()), h.journal.join('\n'),
    JSON.stringify(h.step.status()), out.text()
  ].join('\n');
  assert.ok(!everything.includes(canary), 'canary found in an output');
  assert.deepEqual(out.unhandled, [], 'no unhandled rejection');
}

test('canary (a): a fill that throws with the password in its message and call log', async (t) => {
  const CANARY = 'cnry-a-91f2e7'; // short: errlog's 32-character scrub would not hide it
  const out = capture(t);
  const h = harness(t, { credential: { user: 'qa@partnersinbiz.online', password: CANARY } });
  h.s.hooks.fill = async (ctx, sel, value) => {
    if (sel === PW_SEL) throw new Error(`locator.fill: failed to fill "${value}"\nCall log:\n  - fill("${value}") into ${sel}`);
  };
  const r = await h.open();
  await flush();
  assert.deepEqual(r, SESSION_EXPIRED);
  assert.equal(h.stateOf().lastOutcome, 'unexpected_page');
  assert.equal(h.s.contexts[0].isClosed(), true);
  await assertNoCanary(t, h, CANARY, [r], out);
});

test('canary (b): a fill that never settles, ended by the step timeout, rejecting later with the password', async (t) => {
  const CANARY = 'cnry-b-4c08aa';
  const out = capture(t);
  useClock(t);
  const h = harness(t, { credential: { user: 'qa@partnersinbiz.online', password: CANARY } });
  let late;
  h.s.hooks.fill = (ctx, sel, value) => {
    if (sel !== PW_SEL) return Promise.resolve();
    return new Promise((resolve, reject) => { late = () => reject(new Error(`Timeout 3000ms exceeded filling "${value}"\nCall log:\n  - fill("${value}")`)); });
  };
  const { value: r, elapsed } = await drive(t, h.open());
  assert.deepEqual(r, SESSION_EXPIRED);
  assert.ok(elapsed <= 50_000);
  assert.equal(h.s.contexts[0].isClosed(), true, 'context closed before the late rejection');
  assert.equal(h.stateOf().lastOutcome, 'timeout');
  late();
  await flush(10);
  t.mock.timers.reset();
  await assertNoCanary(t, h, CANARY, [r], out);
});

// ---------------------------------------------------------------------------------------------------------
// Time

test('time: a hung page ends inside 50 s from dispatch() entry', async (t) => {
  const cases = [
    ['goto never settles', (h) => { h.s.hooks.goto = () => new Promise(() => {}); }, { exit: EXIT.NO_BROWSER, ok: false, reason: 'timeout' }],
    ['decision wait never settles', (h) => { h.s.hooks.waitLoginOrLoggedIn = () => new Promise(() => {}); }, SESSION_EXPIRED],
    ['everything after submit hangs', (h) => {
      h.s.hooks.click = () => {
        const hang = () => new Promise(() => {});
        Object.assign(h.s.hooks, { waitLoginOrLoggedIn: hang, inspectLoginForm: hang, fetchFromPage: hang, close: hang });
        return Promise.resolve();
      };
    }, SESSION_EXPIRED]
  ];
  for (const [name, setup, answer] of cases) {
    await t.test(name, async (tt) => {
      useClock(tt);
      const h = harness(tt);
      setup(h);
      const { value, elapsed } = await drive(tt, h.open());
      assert.deepEqual(value, answer);
      assert.ok(elapsed <= 50_000, `answered after ${elapsed} ms`);
      assert.equal(h.d.loginInFlight.size, 0);
    });
  }
});

test('time: a slow authenticate ends at 3 s, and the command still answers inside 50 s', async (t) => {
  useClock(t);
  const signals = [];
  const hang = (url, o) => { signals.push(o.signal); return new Promise(() => {}); };
  let settled = null;
  authenticate({ token: 'tok', issue: 'PAR-7' }, { fetch: hang, apiBase: 'http://api' }).then((v) => { settled = v; });
  await flush();
  t.mock.timers.tick(2999);
  await flush();
  assert.equal(settled, null, 'still waiting just before 3 s');
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(settled, { exit: EXIT.REFUSED_BY_POLICY, ok: false, reason: 'fetch_timeout' });
  assert.equal(signals.length, 1, 'one call, no second fetch');
  assert.equal(signals[0].aborted, true, 'the fetch was aborted');

  // The body read counts too.
  const slowBody = async () => ({ ok: true, json: () => new Promise(() => {}) });
  assert.equal((await drive(t, authenticate({ token: 'tok', issue: 'PAR-7' }, { fetch: slowBody, apiBase: 'http://api' }))).value.reason, 'fetch_timeout');

  const h = harness(t);
  const d = createDispatcher({
    authenticate: (req) => authenticate(req, { fetch: hang, apiBase: 'http://api' }),
    browser: h.fb, policy: h.policy, sites: h.sites, lease: h.lease, waiting: h.waiting, errorLog: { record: () => {} }, autoLogin: h.step
  });
  const r = await drive(t, d.dispatch({ cmd: 'open', token: 'tok', issue: 'PAR-7', identity: ID, args: {} }));
  assert.equal(r.value.reason, 'fetch_timeout');
  assert.ok(r.elapsed <= 50_000);
  assert.deepEqual(h.s.events, []);
});

// ---------------------------------------------------------------------------------------------------------
// Daemon wiring

test('daemon: no autoLogin key -> no /status field; an enforce entry -> one credential stat at start, a row in /status', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pib-autologin-daemon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credDir = path.join(dir, 'creds');
  fs.mkdirSync(credDir);
  fs.writeFileSync(credentialPath(credDir, ID), JSON.stringify({ user: 'u', password: 'p' }));
  const policyPath = path.join(dir, 'policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ version: 1, agents: { [AGENT]: { identities: [ID] } }, identities: {} }));
  const write = (sites) => { const p = path.join(dir, `sites-${Math.random()}.json`); fs.writeFileSync(p, JSON.stringify(sites)); return p; };
  const env = (sitesPath) => ({
    PIB_BROWSER_POLICY: policyPath, PIB_BROWSER_SITES: sitesPath, PIB_BROWSER_STATE_DIR: dir,
    PIB_BROWSER_SOCKET: path.join(dir, 'd.sock'), PIB_BROWSER_PROFILES: path.join(dir, 'profiles'), CREDENTIALS_DIRECTORY: credDir
  });
  const quiet = { logger: () => {}, playwright: { chromium: {} } };
  const cred = spyCredentials(t, credDir);

  const off = buildDaemon(env(write({ sites: { 'paperclip-qa': SITE } })), quiet);
  assert.equal(off.autoLoginStatus(), null);
  assert.equal(typeof off.takeover.canStart, 'function');
  assert.equal(off.takeover.canStart(ID), true);
  assert.deepEqual(cred.counts, { stat: 0, read: 0 });

  const on = buildDaemon(env(write({ sites: { 'paperclip-qa': SITE }, autoLogin: { [ID]: ENTRY('enforce') } })), quiet);
  assert.deepEqual(cred.counts, { stat: 1, read: 0 });
  assert.deepEqual(on.autoLoginStatus(), [{ identity: ID, mode: 'enforce', lastOutcome: null, lastAt: null, stopped: null, credential: true }]);
  assert.deepEqual(cred.counts, { stat: 2, read: 0 });
});
