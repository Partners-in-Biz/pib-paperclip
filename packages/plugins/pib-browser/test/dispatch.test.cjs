'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EXIT } = require('../src/exit-codes.cjs');
const { createDispatcher, COMMANDS } = require('../src/dispatch.cjs');
const { createFakeBrowser } = require('./fake-browser.cjs');
const { createLease } = require('../src/lease.cjs');

const h = (o = {}) => {
  const { dispatch } = createDispatcher({
    authenticate: o.authenticate || (async () => ({
      ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1234', companyId: 'ca' }
    })),
    browser: o.browser || createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'Home Dashboard' } }),
    policy: o.policy || {
      version: 1, agents: { 'a1': { identities: ['client:ca:meta'] } },
      identities: { 'client:ca:meta': { origins: ['https://business.facebook.com'] } }
    },
    sites: o.sites || { sites: { meta: {
      label: 'Meta', origins: ['https://business.facebook.com'],
      loggedIn: { url: 'https://business.facebook.com/latest/home', expect: 'Home' },
      confirm: [], redact: [], destructive: { selectors: ['[data-action=delete]'], text: ['delete'] }
    }}},
    clock: o.clock || (() => new Date('2026-01-01T10:00:00Z')),
    checkFill: o.checkFill !== undefined ? o.checkFill : () => ({ ok: true }),
    lease: o.lease, waiting: o.waiting
  });
  return { dispatch };
};

test('COMMANDS and invalid commands', async () => {
  assert.deepEqual(COMMANDS, ['open', 'goto', 'click', 'drag', 'upload', 'fill', 'select', 'text', 'shot', 'net', 'close']);
  assert(Object.isFrozen(COMMANDS), 'frozen');

  for (const [cmd] of [['cookies'], ['storage'], ['evaluate'], [''], ['unknown'], [null]]) {
    let authCalled = false;
    const { dispatch } = h({ authenticate: async () => { authCalled = true; return { ok: true }; } });
    const result = await dispatch({ cmd });
    assert.equal(result.exit, EXIT.USAGE, `${cmd}`);
    assert.equal(authCalled, false, `auth should not be called for ${cmd}`);
  }
});

[
  ['bad token', { authenticate: async () => ({ exit: EXIT.REFUSED_BY_POLICY, reason: 'bad_token' }) }, 'open', { token: 'bad', issue: 'PAR-1234', identity: 'client:ca:meta' }, EXIT.REFUSED_BY_POLICY],
  ['other company', { authenticate: async () => ({ exit: EXIT.REFUSED_BY_POLICY, reason: 'issue_other_company' }) }, 'open', { token: 'valid', issue: 'OTHER-999', identity: 'client:ca:meta' }, EXIT.REFUSED_BY_POLICY],
  ['invalid identity', {}, 'open', { token: 'valid', issue: 'PAR-1234', identity: 'bad-format' }, EXIT.USAGE],
  ['session expired', { browser: createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'No' } }) }, 'open', { token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' }, EXIT.SESSION_EXPIRED],
].forEach(([label, cfg, cmd, req, exitExpected]) => {
  test(label + ' -> ' + exitExpected, async () => {
    const { dispatch } = h(cfg);
    const r = await dispatch({ cmd, ...req });
    assert.equal(r.exit, exitExpected);
  });
});

test('open happy path', async () => {
  const { dispatch } = h();
  const r = await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  assert.equal(r.exit, EXIT.DONE);
});

test('goto happy path', async () => {
  const { dispatch } = h({
    browser: createFakeBrowser({
      'https://business.facebook.com/latest/home': { text: 'Home' },
      'https://business.facebook.com/campaigns': { text: 'Campaigns' }
    })
  });
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'goto', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { url: 'https://business.facebook.com/campaigns' } });
  assert.equal(r.exit, EXIT.DONE);
});

test('fill happy path with data', async () => {
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'fill', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'input#email', value: 'test@example.com' } });
  assert.equal(r.exit, EXIT.DONE);
  assert.deepEqual(r.data, { filled: true });
});

test('fill never echoes canary', async () => {
  const CANARY = 'THIS_IS_A_CANARY_STRING_12345';
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'fill', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'input#secret', value: CANARY } });
  assert(!JSON.stringify(r).includes(CANARY));
});

test('text happy path', async () => {
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'text', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'body' } });
  assert.equal(r.exit, EXIT.DONE);
  assert(typeof r.data.text === 'string');
});


test('shot expect missing -> 4', async () => {
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'shot', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { expect: 'Nonexistent' } });
  assert.equal(r.exit, EXIT.EXPECT_MISSING);
});

test('shot failure -> 5', async () => {
  const { dispatch } = h({
    browser: { newContext: () => ({ goto: async () => {}, hasText: async () => true, text: async () => 'test', shot: async () => null, click: async () => {}, fill: async () => {}, close: async () => {}, violations: () => [] }) }
  });
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'shot', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: {} });
  assert.equal(r.exit, EXIT.NO_SCREENSHOT);
});

test('close removes session', async () => {
  const { dispatch } = h();
  const { dispatch: d2, sessions } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1234', companyId: 'ca' } }),
    browser: createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'Home Dashboard' } }),
    policy: { version: 1, agents: { 'a1': { identities: ['client:ca:meta'] } }, identities: { 'client:ca:meta': { origins: ['https://business.facebook.com'] } } },
    sites: { sites: { meta: { label: 'Meta', origins: ['https://business.facebook.com'], loggedIn: { url: 'https://business.facebook.com/latest/home', expect: 'Home' }, confirm: [], redact: [], destructive: { selectors: [], text: [] } }}},
    clock: () => new Date('2026-01-01T10:00:00Z')
  });
  await d2({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  assert.equal(sessions.has('a1|client:ca:meta'), true);
  await d2({ cmd: 'close', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  assert.equal(sessions.has('a1|client:ca:meta'), false);
});

test('click missing selector -> 2', async () => {
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'click', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: {} });
  assert.equal(r.exit, EXIT.USAGE);
});

test('shot region invalid -> 2', async () => {
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'shot', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { region: 'invalid' } });
  assert.equal(r.exit, EXIT.USAGE);
});

test('open with no browser -> 3', async () => {
  const { dispatch } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1234', companyId: 'ca' } }),
    browser: null,
    policy: { version: 1, agents: { 'a1': { identities: ['client:ca:meta'] } }, identities: { 'client:ca:meta': { origins: ['https://business.facebook.com'] } } },
    sites: { sites: { meta: { label: 'Meta', origins: ['https://business.facebook.com'], loggedIn: { url: 'https://business.facebook.com/latest/home', expect: 'Home' }, confirm: [], redact: [], destructive: { selectors: [], text: [] } } } },
    clock: () => new Date('2026-01-01T10:00:00Z')
  });
  const r = await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  assert.equal(r.exit, EXIT.NO_BROWSER);
  assert.equal(r.reason, 'no_browser');
});

test('destructive click -> 8', async () => {
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'click', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: '[data-action=delete]', text: 'delete' } });
  assert.equal(r.exit, EXIT.NEEDS_APPROVAL);
});

test('text redaction applied', async () => {
  const { dispatch } = h({
    browser: createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'Home Dashboard. Bearer secret123 in response.' } })
  });
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'text', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'body' } });
  assert.equal(r.exit, EXIT.DONE);
  assert(!r.data.text.includes('secret123'));
  assert(r.data.text.includes('[redacted]'));
});


test('open closes existing session for same agentId|identity', async () => {
  const browser = createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'Home Dashboard' } });
  const { dispatch: d2, sessions } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1234', companyId: 'ca' } }),
    browser,
    policy: { version: 1, agents: { 'a1': { identities: ['client:ca:meta'] } }, identities: { 'client:ca:meta': { origins: ['https://business.facebook.com'] } } },
    sites: { sites: { meta: { label: 'Meta', origins: ['https://business.facebook.com'], loggedIn: { url: 'https://business.facebook.com/latest/home', expect: 'Home' }, confirm: [], redact: [], destructive: { selectors: [], text: [] } }}},
    clock: () => new Date('2026-01-01T10:00:00Z')
  });
  await d2({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const firstCtx = browser.lastContext();
  assert(firstCtx);
  await d2({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const secondCtx = browser.lastContext();
  assert(secondCtx);
  assert.notEqual(firstCtx, secondCtx);
  assert.equal(sessions.has('a1|client:ca:meta'), true);
});

test('afterOp builds reason from host only', async () => {
  const browser = createFakeBrowser({
    'https://business.facebook.com/latest/home': { text: 'Home Dashboard', links: { 'a.go': 'https://user:pw@evil.example.com:8443/a/b?token=abc#x' } }
  });
  const { dispatch } = h({ browser, policy: { version: 1, agents: { 'a1': { identities: ['client:ca:meta'] } }, identities: { 'client:ca:meta': { origins: ['https://business.facebook.com'] } } } });
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'click', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'a.go' } });
  assert.equal(r.exit, EXIT.REFUSED_BY_POLICY);
  assert.match(r.reason, /evil\.example\.com:8443/);
  assert(!r.reason.includes('user'));
  assert(!r.reason.includes('pw'));
  assert(!r.reason.includes('/a/b'));
  assert(!r.reason.includes('token'));
});

test('click refusal closes context after approval failure', async () => {
  const browser = createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'Home Dashboard' } });
  const { dispatch } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1234', companyId: 'ca' } }),
    browser,
    policy: { version: 1, agents: { 'a1': { identities: ['client:ca:meta'] } }, identities: { 'client:ca:meta': { origins: ['https://business.facebook.com'] } } },
    sites: { sites: { meta: { label: 'Meta', origins: ['https://business.facebook.com'], loggedIn: { url: 'https://business.facebook.com/latest/home', expect: 'Home' }, confirm: [], redact: [], destructive: { selectors: ['[data-action=delete]'], text: ['delete'] } } } },
    clock: () => new Date('2026-01-01T10:00:00Z'),
    verifyApproval: async () => ({ exit: EXIT.NEEDS_APPROVAL, ok: false, reason: 'approval_marker_missing' })
  });
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const ctx = browser.lastContext();
  assert.equal(ctx._closeCount(), 0);
  const r = await dispatch({ cmd: 'click', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: '[data-action=delete]', text: 'delete', approval: 'PAR-123' } });
  assert.equal(r.exit, EXIT.NEEDS_APPROVAL);
  assert.equal(ctx._closeCount(), 1, 'Context should be closed on approval failure');
});

test('fill refusal closes context on fill check failure', async () => {
  const browser = createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'Home Dashboard' } });
  const { dispatch } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1234', companyId: 'ca' } }),
    browser,
    policy: { version: 1, agents: { 'a1': { identities: ['client:ca:meta'] } }, identities: { 'client:ca:meta': { origins: ['https://business.facebook.com'] } } },
    sites: { sites: { meta: { label: 'Meta', origins: ['https://business.facebook.com'], loggedIn: { url: 'https://business.facebook.com/latest/home', expect: 'Home' }, confirm: [], redact: [], destructive: { selectors: [], text: [] } } } },
    clock: () => new Date('2026-01-01T10:00:00Z'),
    checkFill: () => ({ ok: false, reason: 'fill_not_allowed' })
  });
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const ctx = browser.lastContext();
  assert.equal(ctx._closeCount(), 0);
  const r = await dispatch({ cmd: 'fill', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'input#email', value: 'test@example.com' } });
  assert.equal(r.exit, EXIT.REFUSED_BY_POLICY);
  assert.equal(ctx._closeCount(), 1, 'Context should be closed on fill check failure');
});

test('dispatch passes apiBase to authenticate (PAR-8357)', async () => {
  let seen;
  const { dispatch } = createDispatcher({
    apiBase: 'http://127.0.0.1:3100',
    authenticate: async (req, opts) => { seen = opts; return { ok: false, exit: EXIT.USAGE, reason: 'x' }; }
  });
  await dispatch({ cmd: 'open', token: 't', issue: 'PAR-1', identity: 'pib:search-console' });
  assert.equal(seen.apiBase, 'http://127.0.0.1:3100');
});

test('real authenticate via dispatcher hits <apiBase>/api/agents/me (PAR-8357)', async () => {
  const { authenticate } = require('../src/auth.cjs');
  const urls = [];
  const fakeFetch = async (u) => { urls.push(u); return { ok: false, status: 401, json: async () => ({}) }; };
  const { dispatch } = createDispatcher({
    apiBase: 'http://api.test',
    authenticate: (req, opts) => authenticate(req, { ...opts, fetch: fakeFetch })
  });
  const r = await dispatch({ cmd: 'open', token: 't', issue: 'PAR-1', identity: 'pib:search-console' });
  assert.equal(urls[0], 'http://api.test/api/agents/me');
  assert.notEqual(r.reason, 'fetch_error');
});

test('open: a refused origin reached while waiting for the logged-in text is an origin wall, not a session (2026-11-12)', async () => {
  for (const textShows of [true, false]) {
    const violations = [];
    let closes = 0;
    const ctx = {
      goto: async () => {},
      hasText: async (text, opts) => {
        assert.ok(opts && opts.timeoutMs > 0, 'open waits for the logged-in text');
        violations.push({ url: 'https://evil.example.net/landing', kind: 'navigation' });
        return textShows;
      },
      text: async () => '', shot: async () => null, click: async () => {}, fill: async () => {},
      close: async () => { closes += 1; }, violations: () => violations
    };
    const { dispatch } = h({ browser: { newContext: () => ctx } });
    const r = await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
    assert.equal(r.exit, EXIT.REFUSED_BY_POLICY, `textShows=${textShows}`);
    assert.equal(r.reason, 'origin_wall: evil.example.net');
    assert.ok(closes >= 1, 'the context is closed');
    const after = await dispatch({ cmd: 'text', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'body' } });
    assert.equal(after.reason, 'no_session', 'no session is kept');
  }
});

test('open: a browser that dies while waiting is browser_closed, not session_expired (2026-11-12)', async () => {
  const dead = () => { const e = new Error('Target page, context or browser has been closed'); e.name = 'TargetClosedError'; return e; };
  const ctx = { goto: async () => {}, hasText: async () => { throw dead(); }, close: async () => {}, violations: () => [] };
  const { dispatch } = h({ browser: { newContext: () => ctx } });
  const r = await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'browser_closed');
});


// ---- Take-over (PAR-14514 S4) ----
function memWaiting() {
  const rows = [];
  return { rows, record: (identity, issue, reason) => rows.push([identity, issue, reason]), list: () => [], clear: () => 0 };
}

test('session_expired puts identity and issue on the waiting list', async () => {
  const waiting = memWaiting();
  const { dispatch } = h({ waiting, browser: createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'No' } }) });
  const r = await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  assert.equal(r.reason, 'session_expired');
  assert.deepEqual(waiting.rows, [['client:ca:meta', 'PAR-1234', 'session_expired']]);
});

test('lease live: every agent command is refused handoff_open (any identity), after auth, and recorded', async () => {
  const lease = createLease();
  const waiting = memWaiting();
  let auths = 0;
  const { dispatch } = h({ lease, waiting, authenticate: async () => { auths++; return { ok: true, agentId: 'a1', companyId: 'ca' }; } });
  assert.equal((await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1', identity: 'client:ca:meta' })).exit, EXIT.DONE);
  lease.start('pib:paperclip', 'user-1');
  for (const cmd of COMMANDS) {
    const r = await dispatch({ cmd, token: 'valid', issue: 'PAR-2', identity: 'client:ca:meta', args: { url: 'https://business.facebook.com/x', selector: 'a' } });
    assert.equal(r.exit, EXIT.NO_BROWSER, cmd);
    assert.equal(r.reason, 'handoff_open', cmd);
  }
  assert.equal(waiting.rows.length, COMMANDS.length);
  assert.ok(waiting.rows.every((w) => w[0] === 'client:ca:meta' && w[1] === 'PAR-2' && w[2] === 'handoff_open'));
  // A failed auth is never recorded: only a checked agent and issue reach the list.
  const bad = h({ lease, waiting, authenticate: async () => ({ exit: EXIT.REFUSED_BY_POLICY, reason: 'agent_auth_failed' }) });
  assert.equal((await bad.dispatch({ cmd: 'open', token: 'x', issue: 'PAR-3', identity: 'client:ca:meta' })).reason, 'agent_auth_failed');
  assert.equal(waiting.rows.length, COMMANDS.length);
  lease.end('released');
  assert.equal((await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1', identity: 'client:ca:meta' })).exit, EXIT.DONE);
});

test('while a release check runs, agents are still refused', async () => {
  const lease = createLease();
  const { dispatch } = h({ lease });
  let finish;
  const check = lease.runCheck(() => new Promise((r) => { finish = r; }));
  assert.equal((await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1', identity: 'client:ca:meta' })).reason, 'handoff_open');
  finish();
  await check;
  assert.equal((await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1', identity: 'client:ca:meta' })).exit, EXIT.DONE);
});

test('click timeout names the wait reason and keeps the session (PAR-14819)', async () => {
  const browser = createFakeBrowser({ 'https://business.facebook.com/latest/home': { text: 'Home Dashboard' } });
  const orig = browser.newContext;
  browser.newContext = (o) => {
    const ctx = orig(o);
    ctx.click = async () => { const e = new Error('Timeout 15000ms exceeded.'); e.name = 'TimeoutError'; e.waitReason = 'element is not stable'; throw e; };
    return ctx;
  };
  const { dispatch } = h({ browser });
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  const r = await dispatch({ cmd: 'click', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: '#send' } });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'timeout: element is not stable');
  const again = await dispatch({ cmd: 'text', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args: { selector: 'body' } });
  assert.notEqual(again.reason, 'no_session');
});

test('--force without an approval is refused and nothing is done (PAR-14819)', async () => {
  const { dispatch } = h();
  await dispatch({ cmd: 'open', token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta' });
  for (const [cmd, args] of [['click', { selector: '#send', force: true }], ['fill', { selector: '#f', value: 'v', force: true }]]) {
    const r = await dispatch({ cmd, token: 'valid', issue: 'PAR-1234', identity: 'client:ca:meta', args });
    assert.equal(r.exit, EXIT.NEEDS_APPROVAL, cmd);
    assert.equal(r.reason, 'force_needs_approval', cmd);
  }
});
