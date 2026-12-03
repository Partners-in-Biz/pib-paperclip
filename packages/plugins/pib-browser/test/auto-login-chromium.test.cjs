'use strict';
// PAR-16250 M1d: the automatic login in real Chromium, against the fixture site on 127.0.0.1
// (test/fixtures/autologin-site), through the real dispatcher, login step, Playwright driver, state file,
// audit log and error log. Records the step timings and compares them with the plan's budget ("Time").
//
// Host only. CI has no Chromium (pib-plugins-ci.yml installs none; playwright-core ships none), so every
// test here is skipped unless PIB_BROWSER_REAL_CHROMIUM=1. Run on the host:
//   PIB_BROWSER_REAL_CHROMIUM=1 node --test test/auto-login-chromium.test.cjs
// Chromium is PIB_BROWSER_CHROMIUM (a path, as for the daemon), else the newest chromium-*/chrome-linux64
// under ~/.cache/ms-playwright or /opt/pib-browser/ms-playwright. Headed like the daemon (on a display you
// own, e.g. under xvfb-run, never :99): PIB_BROWSER_HEADLESS=0. PIB_BROWSER_TIMINGS_OUT=<file> writes the
// recorded run as JSON.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EXIT } = require('../src/exit-codes.cjs');
const { createDispatcher } = require('../src/dispatch.cjs');
const { createLease } = require('../src/lease.cjs');
const { createWaitingList } = require('../src/waiting.cjs');
const { createHandoff } = require('../src/handoff.cjs');
const { createErrorLog } = require('../src/errlog.cjs');
const {
  loadAutoLogin, createAutoLoginState, createAuditLog, createLoginStep, credentialPath, COMMAND_DEADLINE_MS, MIN_LEFT_MS
} = require('../src/auto-login.cjs');
const { createPlaywrightBrowser } = require('../src/driver-playwright.cjs');
const { startFixtureSite, fixtureConfig } = require('./fixtures/autologin-site/server.cjs');

const ENABLED = process.env.PIB_BROWSER_REAL_CHROMIUM === '1';
const SKIP = ENABLED ? false : 'real Chromium: host only, set PIB_BROWSER_REAL_CHROMIUM=1';
const HEADLESS = process.env.PIB_BROWSER_HEADLESS !== '0';
const ID = 'pib:autologin-fixture';
const AGENT = 'a0000000-0000-4000-8000-0000000000d1';
const USER = 'qa-fixture@example.test';
// Budget from the plan's "Time": the decision by 18 s, and an attempt needs 32 s left of the 50 s.
const BUDGET = Object.freeze({ decisionBy: 18_000, minLeft: MIN_LEFT_MS, submit: 3_000, loggedInText: 15_000, privilege: 12_000, command: COMMAND_DEADLINE_MS });

function findChromium() {
  if (process.env.PIB_BROWSER_CHROMIUM) return process.env.PIB_BROWSER_CHROMIUM;
  for (const root of [path.join(os.homedir(), '.cache/ms-playwright'), '/opt/pib-browser/ms-playwright']) {
    let dirs = [];
    try { dirs = fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1])); } catch (e) { continue; }
    for (const d of dirs) {
      const exe = path.join(root, d, 'chrome-linux64', 'chrome');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

const CHROMIUM = ENABLED ? findChromium() : null;
const run = { chromium: CHROMIUM, headless: HEADLESS, node: process.version, host: os.hostname(), at: new Date().toISOString(), budget: BUDGET, cases: [] };

// Playwright with marks on launch, the document load and the settle wait of the first navigation.
function instrumentedPlaywright(marks) {
  const real = require('playwright-core');
  const mark = (name, start, extra) => marks.push({ name, start, end: Date.now(), ...extra });
  const wrapPage = (page) => {
    if (!page || page.__pibTimed) return page;
    page.__pibTimed = true;
    const goto = page.goto.bind(page);
    page.goto = async (...a) => { const s = Date.now(); try { return await goto(...a); } finally { mark('document', s); } };
    const wfl = page.waitForLoadState.bind(page);
    page.waitForLoadState = async (...a) => { const s = Date.now(); try { return await wfl(...a); } finally { mark('settle', s); } };
    return page;
  };
  return {
    chromium: {
      launchPersistentContext: async (dir, opts) => {
        const s = Date.now();
        const c = await real.chromium.launchPersistentContext(dir, opts);
        mark('launch', s);
        c.pages().forEach(wrapPage);
        const newPage = c.newPage.bind(c);
        c.newPage = async (...a) => wrapPage(await newPage(...a));
        return c;
      }
    }
  };
}

// Marks on every driver method the login step calls.
function instrumentedBrowser(browser, marks) {
  return {
    newContext(opts) {
      const ctx = browser.newContext(opts);
      for (const name of ['waitLoginOrLoggedIn', 'inspectLoginForm', 'fill', 'click', 'fetchFromPage', 'clearSiteCookies', 'close']) {
        const fn = ctx[name];
        if (typeof fn !== 'function') continue;
        ctx[name] = async (...a) => {
          const s = Date.now();
          let state;
          try { const v = await fn(...a); state = v && v.state; return v; } finally { marks.push({ name, start: s, end: Date.now(), ...(state ? { state } : {}) }); }
        };
      }
      return ctx;
    }
  };
}

// Step timings from the marks, in ms. `at` values are from the command's start; others are durations.
function timingsOf(marks, t0, t1) {
  const first = (n, f = () => true) => marks.find((m) => m.name === n && f(m));
  const all = (n) => marks.filter((m) => m.name === n);
  const dur = (m) => (m ? m.end - m.start : null);
  const decision = first('waitLoginOrLoggedIn');
  const check = first('inspectLoginForm', (m) => decision && m.start >= decision.end);
  const fills = all('fill');
  const click = first('click');
  const textMark = click ? first('waitLoginOrLoggedIn', (m) => m.start >= click.end && m.state === 'logged_in') : null;
  const lastPoll = click ? all('waitLoginOrLoggedIn').filter((m) => m.start >= click.end).slice(-1)[0] : null;
  const fetchMark = first('fetchFromPage');
  return {
    launch: dur(first('launch')),
    document: dur(first('document')),
    settle: dur(first('settle')),
    decisionWait: dur(decision),
    decisionAt: decision ? decision.end - t0 : null,
    leftAtAttemptStart: check ? COMMAND_DEADLINE_MS - (check.end - t0) : null,
    submit: fills.length && (click || fills.length) ? (click || fills.slice(-1)[0]).end - fills[0].start : null,
    loggedInText: textMark ? textMark.end - click.end : null,
    afterSubmitUntilOutcome: click && lastPoll ? lastPoll.end - click.end : null,
    privilegeCheck: dur(fetchMark),
    command: t1 - t0
  };
}

// Every file under `dir`, searched for `needle` as UTF-8 and UTF-16LE bytes. Answers the hits' paths.
function filesHolding(dir, needle) {
  const hits = [];
  const pats = [Buffer.from(needle, 'utf8'), Buffer.from(needle, 'utf16le')];
  const walk = (d) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        let b;
        try { b = fs.readFileSync(p); } catch (err) { continue; }
        if (pats.some((x) => b.includes(x))) hits.push(path.relative(dir, p));
      }
    }
  };
  walk(dir);
  return hits;
}

// Rows in the profile's saved-password store; null when Chromium never created the file.
function loginDataRows(profileDir) {
  const file = path.join(profileDir, 'Default', 'Login Data');
  if (!fs.existsSync(file)) return null;
  const { DatabaseSync } = require('node:sqlite');
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pib-logindata-')), 'Login Data');
  fs.copyFileSync(file, copy);
  try {
    const db = new DatabaseSync(copy, { readOnly: true });
    try { return db.prepare('SELECT COUNT(*) AS n FROM logins').get().n; } finally { db.close(); }
  } finally {
    fs.rmSync(path.dirname(copy), { recursive: true, force: true });
  }
}

// One case: a fresh profile, state file and fixture site; one agent `open` on the expired identity.
async function runCase(t, { name, site: siteOpts = {}, typedPassword }) {
  const canary = `CANARY-${crypto.randomBytes(9).toString('hex')}`;
  const accepted = siteOpts.acceptCanary === false ? `other-${crypto.randomBytes(6).toString('hex')}` : canary;
  const fx = await startFixtureSite({ user: USER, password: accepted, ...siteOpts });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pib-autologin-chromium-'));
  t.after(async () => { await fx.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const credDir = path.join(dir, 'credentials');
  const profiles = path.join(dir, 'profiles');
  fs.mkdirSync(credDir);
  fs.writeFileSync(credentialPath(credDir, ID), JSON.stringify({ user: USER, password: typedPassword || canary }), { mode: 0o600 });
  const stateFile = path.join(dir, 'autologin.json');
  const auditPath = path.join(dir, 'autologin-audit.log');
  const errPath = path.join(dir, 'errors.log');
  const journal = [];
  const logger = (l) => journal.push(String(l));
  const { sites, policy } = fixtureConfig({ origin: fx.origin, identity: ID, agentId: AGENT });
  const entries = loadAutoLogin({ sites, policy, logger });
  assert.equal(entries.size, 1, 'the fixture entry loads');
  const state = createAutoLoginState({ file: stateFile, logger });
  const step = createLoginStep({ entries, state, audit: createAuditLog({ path: auditPath, journal: logger }), credentialsDir: credDir, logger });
  const marks = [];
  const pwBrowser = createPlaywrightBrowser({
    playwright: instrumentedPlaywright(marks),
    env: { PIB_BROWSER_CHROMIUM: CHROMIUM, PIB_BROWSER_HEADLESS: HEADLESS ? '1' : '0' },
    profileRoot: profiles
  });
  const lease = createLease({ logger });
  const d = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: AGENT, companyId: 'c1', issue: { identifier: 'PAR-16269' } }),
    browser: instrumentedBrowser(pwBrowser, marks), policy, sites, lease,
    waiting: createWaitingList({ file: path.join(dir, 'waiting.json'), logger }),
    handoff: createHandoff({ dir: path.join(dir, 'handoff'), lease }),
    errorLog: createErrorLog({ path: errPath }),
    autoLogin: step
  });
  const send = (cmd, args = {}) => d.dispatch({ cmd, token: 'tok', issue: 'PAR-16269', identity: ID, args });

  // Everything the process prints while the case runs.
  const printed = [];
  for (const s of [process.stdout, process.stderr]) {
    const orig = s.write;
    t.mock.method(s, 'write', function (chunk, ...rest) { printed.push(String(chunk)); return orig.call(this, chunk, ...rest); });
  }

  const t0 = Date.now();
  const answer = await send('open');
  const t1 = Date.now();
  const after = [];
  if (answer.ok) {
    after.push(await send('net'));
    after.push(await send('text', { selector: 'body' }));
    after.push(await send('close'));
  }
  await new Promise((r) => setTimeout(r, 300)); // a late rejection from a step that ended has time to land
  t.mock.restoreAll();

  const profileDir = path.join(profiles, 'pib_autologin-fixture');
  const st = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).identities[ID] : null;
  const audits = (fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const written = {
    answer: JSON.stringify(answer), after: JSON.stringify(after),
    errors: fs.existsSync(errPath) ? fs.readFileSync(errPath, 'utf8') : '',
    audit: fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '',
    state: fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '',
    journal: journal.join('\n'), printed: printed.join('')
  };
  const canaryIn = Object.keys(written).filter((k) => written[k].includes(canary));
  const result = {
    name,
    answer: { exit: answer.exit, ok: answer.ok, reason: answer.reason || null },
    outcome: st ? st.lastOutcome : null,
    stopped: st && st.stopped ? st.stopped.reason : null,
    attempts: st ? st.attempts.length : 0,
    audit: audits.map((a) => a.outcome),
    signIn: fx.calls.signIn.map((c) => c.status),
    probe: fx.calls.probe.length,
    timings: timingsOf(marks, t0, t1),
    canaryIn,
    canaryInProfile: filesHolding(profileDir, canary),
    loginDataRows: loginDataRows(profileDir),
    errorLogLines: written.errors.trim() ? written.errors.trim().split('\n').length : 0
  };
  run.cases.push(result);
  t.diagnostic(JSON.stringify(result));
  return { result, fx, profileDir, canary, answer };
}

const SESSION_EXPIRED = { exit: EXIT.SESSION_EXPIRED, ok: false, reason: 'session_expired' };

function assertNoCanary(r) {
  assert.deepEqual(r.canaryIn, [], 'canary in no answer, log, audit line, state file or printed output');
  assert.deepEqual(r.canaryInProfile, [], 'canary in no file of the Chromium profile');
}

function assertBudgetBeforeTyping(r) {
  assert.ok(r.timings.decisionAt !== null && r.timings.decisionAt <= BUDGET.decisionBy, `decision by 18 s (was ${r.timings.decisionAt} ms)`);
  assert.ok(r.timings.leftAtAttemptStart >= BUDGET.minLeft, `attempt starts with 32 s left (had ${r.timings.leftAtAttemptStart} ms)`);
}

test('real Chromium found', { skip: SKIP }, () => {
  assert.ok(CHROMIUM && fs.existsSync(CHROMIUM), 'set PIB_BROWSER_CHROMIUM to a Chromium binary');
});

test('success: logged_in, session handed over, Login Data has no row, canary nowhere', { skip: SKIP }, async (t) => {
  const { result: r, profileDir } = await runCase(t, { name: 'success' });
  assert.deepEqual(r.answer, { exit: EXIT.DONE, ok: true, reason: null });
  assert.equal(r.outcome, 'logged_in');
  assert.equal(r.stopped, null);
  assert.deepEqual(r.signIn, [200]);
  assert.equal(r.probe, 1);
  assert.deepEqual(r.audit, ['logged_in']);
  assert.ok(r.loginDataRows === null || r.loginDataRows === 0, `Login Data rows: ${r.loginDataRows}`);
  const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, 'Default', 'Preferences'), 'utf8'));
  assert.equal(prefs.credentials_enable_service, false);
  assert.equal(prefs.profile.password_manager_enabled, false);
  assertNoCanary(r);
  assertBudgetBeforeTyping(r);
  assert.ok(r.timings.submit <= BUDGET.submit, `typing and submit within 3 s (${r.timings.submit} ms)`);
  assert.ok(r.timings.loggedInText <= BUDGET.loggedInText, `logged-in text within 15 s (${r.timings.loggedInText} ms)`);
  assert.ok(r.timings.privilegeCheck <= BUDGET.privilege, `privilege check within 12 s (${r.timings.privilegeCheck} ms)`);
  assert.ok(r.timings.command <= BUDGET.command, `command within 50 s (${r.timings.command} ms)`);
});

test('success on a page that never goes network-idle: the settle cap holds the budget', { skip: SKIP }, async (t) => {
  const { result: r } = await runCase(t, { name: 'success, busy network', site: { busy: true } });
  assert.deepEqual(r.answer, { exit: EXIT.DONE, ok: true, reason: null });
  assert.equal(r.outcome, 'logged_in');
  assert.ok(r.loginDataRows === null || r.loginDataRows === 0);
  assertNoCanary(r);
  assertBudgetBeforeTyping(r);
  assert.ok(r.timings.command <= BUDGET.command);
});

test('wrong password (401): rejected, identity stopped', { skip: SKIP }, async (t) => {
  const { result: r } = await runCase(t, { name: 'wrong password (401)', site: { acceptCanary: false } });
  assert.deepEqual(r.answer, SESSION_EXPIRED);
  assert.equal(r.outcome, 'rejected');
  assert.equal(r.stopped, 'rejected');
  assert.deepEqual(r.signIn, [401]);
  assert.equal(r.probe, 0);
  assertNoCanary(r);
  assertBudgetBeforeTyping(r);
});

test('one-time-code page after submit: challenge, identity stopped', { skip: SKIP }, async (t) => {
  const { result: r } = await runCase(t, { name: 'OTP page after submit', site: { otp: 'after' } });
  assert.deepEqual(r.answer, SESSION_EXPIRED);
  assert.equal(r.outcome, 'challenge');
  assert.equal(r.stopped, 'challenge');
  assert.deepEqual(r.signIn, [200]);
  assert.equal(r.probe, 0);
  assertNoCanary(r);
});

test('one-time-code field on the login page: nothing typed, form_not_found', { skip: SKIP }, async (t) => {
  const { result: r } = await runCase(t, { name: 'OTP field on the login page', site: { otp: 'before' } });
  assert.deepEqual(r.answer, SESSION_EXPIRED);
  assert.equal(r.outcome, 'form_not_found');
  assert.equal(r.stopped, null);
  assert.deepEqual(r.signIn, [], 'nothing was submitted');
  assert.equal(r.timings.submit, null, 'nothing was typed');
  assertNoCanary(r);
});

test('502 on sign-in: server_error, not stopped, counts', { skip: SKIP }, async (t) => {
  const { result: r } = await runCase(t, { name: '502 on sign-in', site: { signInStatus: 502 } });
  assert.deepEqual(r.answer, SESSION_EXPIRED);
  assert.equal(r.outcome, 'server_error');
  assert.equal(r.stopped, null);
  assert.equal(r.attempts, 1);
  assert.deepEqual(r.signIn, [502]);
  assertNoCanary(r);
});

test('privilege answer 200: privilege_unconfirmed, stopped, cookies cleared, never handed over', { skip: SKIP }, async (t) => {
  const { result: r, profileDir, fx } = await runCase(t, { name: 'privilege answer 200', site: { probeStatus: 200 } });
  assert.deepEqual(r.answer, SESSION_EXPIRED);
  assert.equal(r.outcome, 'privilege_unconfirmed');
  assert.equal(r.stopped, 'privilege_unconfirmed');
  assert.deepEqual(r.signIn, [200]);
  assert.equal(r.probe, 1);
  assertNoCanary(r);
  // The site's session cookie is gone from the profile.
  const pw = require('playwright-core');
  const c = await pw.chromium.launchPersistentContext(profileDir, { headless: true, executablePath: CHROMIUM });
  try {
    const left = (await c.cookies(fx.origin)).map((x) => x.name);
    assert.deepEqual(left, [], 'no cookie for the fixture origin');
  } finally {
    await c.close();
  }
});

// Not verified 2: does a Playwright error or call log carry the value being filled? Recorded either way; the
// step must keep it out of every log whichever it is.
test('a fill that cannot finish: timeout, and the canary from its error reaches no log', { skip: SKIP }, async (t) => {
  const { result: r, fx } = await runCase(t, { name: 'password field never fillable (fill times out)', site: { disabledPassword: true } });
  assert.deepEqual(r.answer, SESSION_EXPIRED);
  assert.equal(r.outcome, 'timeout');
  assert.equal(r.stopped, null);
  assert.deepEqual(r.signIn, []);
  assertNoCanary(r);

  const pw = require('playwright-core');
  const b = await pw.chromium.launch({ headless: true, executablePath: CHROMIUM });
  try {
    const page = await b.newPage();
    await page.goto(fx.urls.login);
    const canary = `CANARY-${crypto.randomBytes(9).toString('hex')}`;
    let err = null;
    await page.locator('input[name=password]').fill(canary, { timeout: 500 }).catch((e) => { err = e; });
    assert.ok(err, 'fill on a disabled field fails');
    const finding = { name: 'Not verified 2: Playwright fill error holds the value', errorName: err.name, messageHoldsValue: String(err.message).includes(canary), stackHoldsValue: String(err.stack).includes(canary) };
    run.cases.push(finding);
    t.diagnostic(JSON.stringify(finding));
  } finally {
    await b.close();
  }
});

test.after(() => {
  if (!ENABLED) return;
  const out = process.env.PIB_BROWSER_TIMINGS_OUT;
  if (out) fs.writeFileSync(out, JSON.stringify(run, null, 2) + '\n');
});
