'use strict';
// PAR-16250 M1a: pure parts of automatic login (validator, deny list, state and limits, outcomes, audit).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const {
  AUTO_LOGIN_DENY, OUTCOMES, HOUR_MS, WEEK_MS, AUDIT_MAX_BYTES,
  checkDeny, validateEntry, loadAutoLogin, classifyOutcome, privilegeMatches, createAutoLoginState, createAuditLog
} = require('../src/auto-login.cjs');

const ORIGIN = 'https://paperclip.partnersinbiz.online';
const goodEntry = () => ({
  mode: 'observe',
  loginUrl: `${ORIGIN}/auth`,
  signInPath: '/api/auth/sign-in/email',
  user: 'input[name=email]',
  password: 'input[name=password]',
  submit: 'button[type=submit]',
  privilegeProbe: {
    url: `${ORIGIN}/api/companies/b2b8f471-edba-4d05-abce-f15e99a94d9a/timeline`,
    status: 403,
    bodyEquals: { error: 'Not available for your access level', code: 'MEMBER_RESTRICTED' }
  }
});
const policy = { version: 1, agents: {}, identities: {} };
const sitesWith = (autoLogin) => ({
  version: 1,
  sites: {
    'paperclip-qa': { origins: [ORIGIN] },
    paperclip: { origins: [ORIGIN] },
    meta: { origins: ['https://business.facebook.com'] },
    shop: { origins: ['https://shop.example.com', 'https://checkout.stripe.com'] }
  },
  ...(autoLogin === undefined ? {} : { autoLogin })
});

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pib-autologin-')); }

// ------------------------------------------------------------------------------------------------- deny list
test('deny list: table', () => {
  const rows = [
    // identity, origins, denied, reason
    ['pib:paperclip', [ORIGIN], true, 'identity'],
    ['client:acme:wp', ['https://acme.example.com'], true, 'client'],
    ['client:x:paperclip-qa', [ORIGIN], true, 'client'],
    ['pib:meta', ['https://example.com'], true, 'site'],
    ['pib:google-ads', ['https://example.com'], true, 'site'],
    ['pib:search-console', ['https://example.com'], true, 'site'],
    ['pib:linkedin', ['https://example.com'], true, 'site'],
    ...AUTO_LOGIN_DENY.hostSuffixes.flatMap((s) => [
      ['pib:qa', [`https://${s}`], true, 'host'],
      ['pib:qa', [`https://login.${s}`], true, 'host'],
      ['pib:qa', [`https://A.${s.toUpperCase()}.`], true, 'host']
    ]),
    ['pib:qa', [ORIGIN, 'https://accounts.google.com'], true, 'host'],
    ['pib:qa', ['not a url'], true, 'origin'],
    ['not-an-identity', [ORIGIN], true, 'identity'],
    [null, [ORIGIN], true, 'identity'],
    ['pib:paperclip-qa', [ORIGIN], false],
    ['pib:paperclip-qa', ['http://127.0.0.1:4100'], false],
    ['pib:qa', ['https://notgoogle.com', 'https://google.com.example.org', 'https://mystripe.com'], false]
  ];
  for (const [identity, origins, denied, reason] of rows) {
    const r = checkDeny({ identity, origins });
    assert.equal(r.denied, denied, `${identity} ${origins}`);
    if (denied) assert.equal(r.reason, reason, `${identity} ${origins}`);
  }
});

// ------------------------------------------------------------------------------------------------- validator
test('validator: the plan entry passes; mode absent means off', () => {
  const r = validateEntry(goodEntry());
  assert.equal(r.ok, true);
  assert.equal(r.entry.mode, 'observe');
  assert.equal(r.entry.loginOrigin, ORIGIN);
  const e = goodEntry(); delete e.mode;
  assert.equal(validateEntry(e).entry.mode, 'off');
  for (const mode of ['off', 'observe', 'enforce']) assert.equal(validateEntry({ ...goodEntry(), mode }).ok, true);
});

test('validator: refuses unknown keys and a missing privilegeProbe', () => {
  assert.deepEqual(validateEntry({ ...goodEntry(), otp: 'input[name=code]' }), { ok: false, reason: 'unknown key' });
  assert.deepEqual(validateEntry({ ...goodEntry(), passwordValue: 'x' }), { ok: false, reason: 'unknown key' });
  const e = goodEntry(); delete e.privilegeProbe;
  assert.deepEqual(validateEntry(e), { ok: false, reason: 'missing privilegeProbe' });
  const p = goodEntry(); p.privilegeProbe.extra = 1;
  assert.deepEqual(validateEntry(p), { ok: false, reason: 'unknown privilegeProbe key' });
  for (const k of ['url', 'status', 'bodyEquals']) {
    const q = goodEntry(); delete q.privilegeProbe[k];
    assert.deepEqual(validateEntry(q), { ok: false, reason: `missing privilegeProbe.${k}` });
  }
});

test('validator: field rules', () => {
  const bad = [
    [{ mode: 'on' }, 'mode invalid'],
    [{ loginUrl: 'http://paperclip.partnersinbiz.online/auth' }, 'loginUrl invalid'],
    [{ loginUrl: 'http://localhost:3100/auth' }, 'loginUrl invalid'],
    [{ loginUrl: 'https://u:p@paperclip.partnersinbiz.online/auth' }, 'loginUrl invalid'],
    [{ loginUrl: 'ftp://x/auth' }, 'loginUrl invalid'],
    [{ signInPath: 'api/x' }, 'signInPath invalid'],
    [{ signInPath: '//evil.example/x' }, 'signInPath invalid'],
    [{ signInPath: '/x?y=1' }, 'signInPath invalid'],
    [{ user: '' }, 'user invalid'],
    [{ submit: 'x'.repeat(201) }, 'submit invalid'],
    [{ password: 'input[name=email]' }, 'user and password are the same selector'],
    [{ privilegeProbe: 'x' }, 'privilegeProbe invalid'],
    [{ privilegeProbe: { url: 'https://other.example/x', status: 403, bodyEquals: { a: 'b' } } }, 'privilegeProbe.url invalid'],
    [{ privilegeProbe: { url: `${ORIGIN}/x`, status: 99, bodyEquals: { a: 'b' } } }, 'privilegeProbe.status invalid'],
    [{ privilegeProbe: { url: `${ORIGIN}/x`, status: '403', bodyEquals: { a: 'b' } } }, 'privilegeProbe.status invalid'],
    [{ privilegeProbe: { url: `${ORIGIN}/x`, status: 403, bodyEquals: {} } }, 'privilegeProbe.bodyEquals invalid'],
    [{ privilegeProbe: { url: `${ORIGIN}/x`, status: 403, bodyEquals: { a: { b: 1 } } } }, 'privilegeProbe.bodyEquals invalid']
  ];
  for (const [patch, reason] of bad) assert.deepEqual(validateEntry({ ...goodEntry(), ...patch }), { ok: false, reason }, JSON.stringify(patch));
  assert.deepEqual(validateEntry(null), { ok: false, reason: 'entry must be an object' });
  assert.deepEqual(validateEntry([]), { ok: false, reason: 'entry must be an object' });
  const local = { ...goodEntry(), loginUrl: 'http://127.0.0.1:4100/auth', privilegeProbe: { url: 'http://127.0.0.1:4100/p', status: 403, bodyEquals: { code: 'X' } } };
  assert.equal(validateEntry(local).ok, true);
});

test('loadAutoLogin: no key is today; invalid or denied entries disabled with one line each; never throws', () => {
  const lines = [];
  const logger = (l) => lines.push(l);
  assert.equal(loadAutoLogin({ sites: sitesWith(), policy, logger }).size, 0);
  assert.equal(loadAutoLogin({ sites: null, policy, logger }).size, 0);
  assert.equal(lines.length, 0);

  const map = loadAutoLogin({
    policy,
    logger,
    sites: sitesWith({
      'pib:paperclip-qa': goodEntry(),
      'pib:paperclip': goodEntry(),
      'pib:meta': { ...goodEntry(), loginUrl: 'https://business.facebook.com/login', privilegeProbe: { url: 'https://business.facebook.com/p', status: 403, bodyEquals: { a: 'b' } } },
      'pib:shop': { ...goodEntry(), loginUrl: 'https://shop.example.com/login', privilegeProbe: { url: 'https://shop.example.com/p', status: 403, bodyEquals: { a: 'b' } } },
      'pib:nosite': goodEntry(),
      'pib:bad': { ...goodEntry(), extra: 1 },
      'garbage': goodEntry()
    })
  });
  assert.deepEqual([...map.keys()], ['pib:paperclip-qa']);
  assert.equal(Object.isFrozen(map.get('pib:paperclip-qa')), true);
  assert.equal(lines.length, 6);
  assert.ok(lines.some((l) => l.includes('pib:paperclip disabled: denied (identity)')));
  assert.ok(lines.some((l) => l.includes('pib:meta disabled: loginUrl outside identity origins') || l.includes('pib:meta disabled: denied')));
  assert.ok(lines.some((l) => l.includes('pib:shop disabled: denied (host)')));
  assert.ok(lines.some((l) => l.includes('pib:nosite disabled: loginUrl outside identity origins')));
  assert.ok(lines.some((l) => l.includes('pib:bad disabled: unknown key')));
  assert.ok(lines.some((l) => l.includes('(invalid identity) disabled: identity invalid')));
  // No selector or URL value leaks into a log line.
  for (const l of lines) assert.ok(!/input\[|https?:/.test(l), l);

  lines.length = 0;
  assert.equal(loadAutoLogin({ sites: sitesWith([]), policy, logger }).size, 0);
  assert.equal(lines.length, 1);
  assert.doesNotThrow(() => loadAutoLogin({ sites: sitesWith({ 'pib:paperclip-qa': goodEntry() }), policy: undefined, logger: () => { throw new Error('x'); } }));
  const hostile = { version: 1, sites: {}, get autoLogin() { throw new Error('boom'); } };
  assert.equal(loadAutoLogin({ sites: hostile, policy, logger: () => {} }).size, 0);
});

// ------------------------------------------------------------------------------------------------- state
function memFs(initial) {
  const files = new Map(initial === undefined ? [] : [['/s/autologin.json', initial]]);
  const fake = {
    files,
    failRead: null,
    failWrite: false,
    readFileSync(p) {
      if (fake.failRead) { const e = new Error('read failed'); e.code = fake.failRead; throw e; }
      if (!files.has(p)) { const e = new Error('nope'); e.code = 'ENOENT'; throw e; }
      return files.get(p);
    },
    writeFileSync(p, data, opts) {
      if (fake.failWrite) { const e = new Error('disk full'); e.code = 'ENOSPC'; throw e; }
      assert.equal(opts.mode, 0o600);
      files.set(p, data);
    },
    renameSync(a, b) { files.set(b, files.get(a)); files.delete(a); },
    rmSync(p) { files.delete(p); }
  };
  return fake;
}
const ID = 'pib:paperclip-qa';
function mkState(fsFake, t0 = Date.parse('2026-12-03T10:00:00Z')) {
  const clock = { t: t0 };
  const logs = [];
  const st = createAutoLoginState({ file: '/s/autologin.json', fs: fsFake, now: () => clock.t, logger: (l) => logs.push(l) });
  return { st, clock, logs };
}

test('state: missing file is empty; an attempt is allowed and recorded', () => {
  const f = memFs();
  const { st } = mkState(f);
  assert.deepEqual(st.check(ID), { ok: true });
  assert.deepEqual(st.recordAttempt(ID), { ok: true });
  const j = JSON.parse(f.files.get('/s/autologin.json'));
  assert.equal(j.identities[ID].attempts.length, 1);
});

test('state: read throws -> no attempt', () => {
  const f = memFs(JSON.stringify({ v: 1, identities: {} }));
  f.failRead = 'EACCES';
  const { st, logs } = mkState(f);
  assert.deepEqual(st.check(ID), { ok: false, reason: 'state_unreadable' });
  assert.deepEqual(st.recordAttempt(ID), { ok: false, reason: 'state_unreadable' });
  assert.equal(logs.length, 2);
  assert.ok(logs[0].includes('EACCES'));
});

test('state: corrupt JSON or a wrong shape -> no attempt', () => {
  for (const raw of ['{not json', '', 'null', '[]', '{"v":2,"identities":{}}',
    JSON.stringify({ v: 1, identities: { [ID]: { attempts: ['yesterday-ish'] } } }),
    JSON.stringify({ v: 1, identities: { [ID]: { attempts: [], stopped: { reason: 'nope', at: '2026-12-03T00:00:00Z' } } } })]) {
    const { st } = mkState(memFs(raw));
    assert.deepEqual(st.check(ID), { ok: false, reason: 'state_corrupt' }, raw);
    assert.deepEqual(st.recordAttempt(ID), { ok: false, reason: 'state_corrupt' }, raw);
  }
});

test('state: write throws -> no attempt (the caller types nothing)', () => {
  const f = memFs();
  f.failWrite = true;
  const { st, logs } = mkState(f);
  assert.deepEqual(st.check(ID), { ok: true });
  assert.deepEqual(st.recordAttempt(ID), { ok: false, reason: 'state_write_failed' });
  assert.equal([...f.files.keys()].length, 0, 'no temp file left');
  assert.ok(logs.some((l) => l.includes('ENOSPC')));
});

test('state: second attempt inside the hour refused; fourth inside 7 days refused', () => {
  const f = memFs();
  const { st, clock } = mkState(f);
  assert.deepEqual(st.recordAttempt(ID), { ok: true });
  clock.t += HOUR_MS - 1000;
  assert.deepEqual(st.check(ID), { ok: false, reason: 'hourly_limit' });
  assert.deepEqual(st.recordAttempt(ID), { ok: false, reason: 'hourly_limit' });
  clock.t += 2000;
  assert.deepEqual(st.recordAttempt(ID), { ok: true });
  clock.t += 2 * HOUR_MS;
  assert.deepEqual(st.recordAttempt(ID), { ok: true });
  clock.t += 2 * HOUR_MS;
  assert.deepEqual(st.check(ID), { ok: false, reason: 'weekly_limit' });
  assert.deepEqual(st.recordAttempt(ID), { ok: false, reason: 'weekly_limit' });
  // Another identity has its own count.
  assert.deepEqual(st.check('pib:other-qa'), { ok: true });
  // The first attempt ages out after 7 days.
  clock.t = Date.parse('2026-12-03T10:00:00Z') + WEEK_MS + 1000;
  assert.deepEqual(st.check(ID), { ok: true });
});

test('state: one attempt at a time daemon-wide', () => {
  const { st } = mkState(memFs());
  const release = st.acquire(ID);
  assert.equal(typeof release, 'function');
  assert.equal(st.busy(), true);
  assert.equal(st.acquire('pib:other-qa'), null);
  assert.deepEqual(st.check('pib:other-qa'), { ok: false, reason: 'attempt_running' });
  release();
  assert.equal(st.busy(), false);
  assert.deepEqual(st.check('pib:other-qa'), { ok: true });
  release(); // second call is harmless
  const r2 = st.acquire('pib:other-qa');
  release(); // a stale release does not free a newer holder
  assert.equal(st.busy(), true);
  r2();
});

test('state: a cleared stop mark keeps the attempt times', () => {
  const f = memFs();
  const { st, clock } = mkState(f);
  st.recordAttempt(ID);
  assert.deepEqual(st.recordOutcome(ID, 'rejected'), { ok: true, stopped: true });
  clock.t += 2 * HOUR_MS;
  assert.deepEqual(st.check(ID), { ok: false, reason: 'stopped' });
  assert.deepEqual(st.clearStop(ID, { by: 'session' }), { ok: true, cleared: true });
  const j = JSON.parse(f.files.get('/s/autologin.json'));
  assert.equal(j.identities[ID].stopped, null);
  assert.equal(j.identities[ID].attempts.length, 1);
  assert.equal(j.identities[ID].lastOutcome, 'rejected');
  assert.deepEqual(st.check(ID), { ok: true });
  // Clearing again, or with no mark, changes nothing.
  assert.deepEqual(st.clearStop(ID, { by: 'session' }), { ok: true, cleared: false });
  assert.deepEqual(st.clearStop(ID, {}), { ok: false, reason: 'not_allowed' });
});

test('state: privilege_unconfirmed is cleared by root only', () => {
  const f = memFs();
  const { st } = mkState(f);
  st.recordAttempt(ID);
  st.recordOutcome(ID, 'privilege_unconfirmed');
  assert.deepEqual(st.clearStop(ID, { by: 'session' }), { ok: false, reason: 'root_only' });
  assert.deepEqual(st.check(ID).reason, 'stopped');
  assert.deepEqual(st.clearStop(ID, { by: 'root' }), { ok: true, cleared: true });
  assert.equal(JSON.parse(f.files.get('/s/autologin.json')).identities[ID].attempts.length, 1);
});

test('state: a stop whose write failed still holds for this daemon', () => {
  const f = memFs();
  const { st, clock } = mkState(f);
  st.recordAttempt(ID);
  f.failWrite = true;
  assert.deepEqual(st.recordOutcome(ID, 'challenge'), { ok: false, reason: 'state_write_failed' });
  f.failWrite = false;
  clock.t += 2 * HOUR_MS;
  assert.deepEqual(st.check(ID), { ok: false, reason: 'stopped' });
  assert.equal(st.summary()[0].stopped, 'challenge');
  // A read failure while recording a stopping outcome also holds the stop in memory.
  const g = memFs();
  const s2 = mkState(g).st;
  s2.recordAttempt(ID);
  g.failRead = 'EIO';
  assert.equal(s2.recordOutcome(ID, 'rejected').ok, false);
  g.failRead = null;
  assert.deepEqual(s2.check(ID), { ok: false, reason: 'stopped' });
  assert.deepEqual(s2.clearStop(ID, { by: 'session' }), { ok: true, cleared: true });
});

test('state: real file is written 0600 and read back', () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'autologin.json');
    const st = createAutoLoginState({ file });
    assert.deepEqual(st.recordAttempt(ID), { ok: true });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['autologin.json']);
    assert.equal(st.recordOutcome(ID, 'logged_in').ok, true);
    const [row] = st.summary();
    assert.equal(row.identity, ID);
    assert.equal(row.lastOutcome, 'logged_in');
    assert.equal(row.stopped, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------- outcomes
test('outcome table: each row sets or leaves the stop mark as listed', () => {
  const rows = [
    // facts, outcome, stops
    [{ signInStatus: 200, loggedIn: true, privilegeOk: true }, 'logged_in', false],
    [{ signInStatus: 200, loggedIn: true, privilegeOk: false }, 'privilege_unconfirmed', true],
    [{ signInStatus: 204, loggedIn: true }, 'privilege_unconfirmed', true],
    [{ signInStatus: 401 }, 'rejected', true],
    [{ signInStatus: 403 }, 'rejected', true],
    [{ signInStatus: 429 }, 'rejected', true],
    [{ challenge: true, signInStatus: 200 }, 'challenge', true],
    [{ challenge: true }, 'challenge', true],
    [{ signInStatus: 200, loggedIn: false }, 'unexpected_page', true],
    [{ signInStatus: 302, loggedIn: true, privilegeOk: true }, 'unexpected_page', true],
    [{ signInStatus: 400 }, 'unexpected_page', true],
    [{ signInStatus: 500 }, 'server_error', false],
    [{ signInStatus: 503, timedOut: true }, 'server_error', false],
    [{ signInStatus: null }, 'server_error', false],
    [{}, 'server_error', false],
    [{ timedOut: true }, 'timeout', false],
    [{ signInStatus: 200, timedOut: true }, 'timeout', false],
    [null, 'form_not_found', false],
    [null, 'no_time', false],
    [null, 'handoff_open', false]
  ];
  for (const [facts, outcome, stops] of rows) {
    if (facts) assert.equal(classifyOutcome(facts), outcome, JSON.stringify(facts));
    const f = memFs();
    const { st, clock } = mkState(f);
    assert.deepEqual(st.recordAttempt(ID), { ok: true });
    assert.deepEqual(st.recordOutcome(ID, outcome), { ok: true, stopped: stops }, outcome);
    const e = JSON.parse(f.files.get('/s/autologin.json')).identities[ID];
    assert.equal(e.lastOutcome, outcome);
    assert.equal(Boolean(e.stopped), stops, outcome);
    assert.equal(e.attempts.length, 1, `${outcome} counts toward the limit`);
    clock.t += 2 * HOUR_MS;
    assert.deepEqual(st.check(ID), stops ? { ok: false, reason: 'stopped' } : { ok: true }, outcome);
  }
  assert.deepEqual(Object.keys(OUTCOMES).sort(), rows.map((r) => r[1]).filter((v, i, a) => a.indexOf(v) === i).sort());
  const { st } = mkState(memFs());
  assert.deepEqual(st.recordOutcome(ID, 'whatever'), { ok: false, reason: 'unknown_outcome' });
});

test('privilege check: only the exact configured answer passes', () => {
  const probe = goodEntry().privilegeProbe;
  const exact = JSON.stringify(probe.bodyEquals);
  assert.equal(privilegeMatches({ status: 403, body: exact }, probe), true);
  assert.equal(privilegeMatches({ status: 403, body: { ...probe.bodyEquals } }, probe), true);
  assert.equal(privilegeMatches({ status: 403, body: JSON.stringify({ code: 'MEMBER_RESTRICTED', error: 'Not available for your access level' }) }, probe), true);
  const fails = [
    { status: 200, body: exact },
    { status: 500, body: exact },
    { status: 302, body: '' },
    { status: 200, body: '<html>login</html>' },
    { status: 403, body: '' },
    { status: 403, body: '{not json' },
    { status: 403, body: 'null' },
    { status: 403, body: '[]' },
    { status: 403, body: JSON.stringify({ ...probe.bodyEquals, code: 'FORBIDDEN' }) },
    { status: 403, body: JSON.stringify({ code: 'MEMBER_RESTRICTED' }) },
    { status: 403, body: JSON.stringify({ ...probe.bodyEquals, admin: true }) },
    { status: 403, body: ' '.repeat(9000) + exact },
    { status: '403', body: exact },
    { status: 403 },
    null,
    undefined
  ];
  for (const a of fails) assert.equal(privilegeMatches(a, probe), false, JSON.stringify(a));
  assert.equal(privilegeMatches({ status: 403, body: exact }, { status: 403, bodyEquals: {} }), false);
  assert.equal(privilegeMatches({ status: 403, body: exact }, null), false);
  // Feeds the classifier: a timed-out probe (no answer) is privilege_unconfirmed.
  assert.equal(classifyOutcome({ signInStatus: 200, loggedIn: true, privilegeOk: privilegeMatches(null, probe) }), 'privilege_unconfirmed');
});

// ------------------------------------------------------------------------------------------------- audit
const CANARY_USER = 'qa-canary-user@example.com';
const CANARY_PASS = 'Canary-Pass-7f3e';

test('audit: allow-listed fields only, 0600, journal line, never a user name, selector, URL or error', () => {
  const dir = tmpDir();
  try {
    const p = path.join(dir, 'autologin-audit.log');
    const journal = [];
    const audit = createAuditLog({ path: p, clock: () => new Date('2026-12-03T10:00:00Z'), journal: (l) => journal.push(l) });
    audit.record({
      identity: ID, issue: 'PAR-16266', agentId: '012aeb07-c18c-4566-b8cb-4a79e1ba5aad', mode: 'enforce', outcome: 'rejected', ms: 1234.4,
      user: CANARY_USER, password: CANARY_PASS, selector: 'input[name=email]', url: `${ORIGIN}/auth?token=secret`, error: new Error(`fill failed ${CANARY_PASS}`)
    });
    audit.record({ identity: ID, mode: 'observe', outcome: 'would_attempt', ms: 5 });
    audit.record({ identity: `${ORIGIN}/x?q=1`, issue: 'x?y', agentId: CANARY_USER, mode: CANARY_PASS, outcome: `error: ${CANARY_PASS}`, ms: -1 });
    assert.equal(fs.statSync(p).mode & 0o777, 0o600);
    const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.deepEqual(JSON.parse(lines[0]), {
      ts: '2026-12-03T10:00:00.000Z', event: 'autologin', identity: ID, issue: 'PAR-16266',
      agent: '012aeb07-c18c-4566-b8cb-4a79e1ba5aad', mode: 'enforce', outcome: 'rejected', ms: 1234
    });
    assert.equal(JSON.parse(lines[1]).outcome, 'would_attempt');
    assert.deepEqual(JSON.parse(lines[2]), { ts: '2026-12-03T10:00:00.000Z', event: 'autologin', identity: null, issue: null, agent: null, mode: null, outcome: 'unknown', ms: null });
    const all = fs.readFileSync(p, 'utf8') + journal.join('\n');
    for (const needle of [CANARY_USER, CANARY_PASS, 'input[', 'http', 'token=', 'fill failed']) assert.ok(!all.includes(needle), needle);
    assert.equal(journal.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit: rotates at 1 MB and never throws', () => {
  const dir = tmpDir();
  try {
    const p = path.join(dir, 'autologin-audit.log');
    fs.writeFileSync(p, 'x'.repeat(AUDIT_MAX_BYTES), { mode: 0o600 });
    const audit = createAuditLog({ path: p, journal: () => {} });
    audit.record({ identity: ID, mode: 'enforce', outcome: 'logged_in', ms: 1 });
    assert.equal(fs.statSync(p + '.1').size, AUDIT_MAX_BYTES);
    assert.equal(fs.readFileSync(p, 'utf8').trim().split('\n').length, 1);
    const broken = createAuditLog({ path: path.join(dir, 'missing', 'audit.log'), journal: () => { throw new Error('x'); } });
    assert.doesNotThrow(() => broken.record({ identity: ID, outcome: 'timeout' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
