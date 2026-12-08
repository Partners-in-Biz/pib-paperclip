'use strict';
// PAR-16250 M1d: a small sign-in site on 127.0.0.1 for the real-Chromium automatic-login test
// (test/auto-login-chromium.test.cjs). It copies the shape of the Paperclip board that matters to the
// login step: a single-page app whose logged-in page sends a logged-out visitor to /auth on the client
// side, a sign-in form posted by script to /api/auth/sign-in/email, and the member-restriction answer on
// the privilege probe. Options pick one case:
//   signInStatus  force this status on every sign-in (502 for "502 on sign-in"); otherwise 200 when the
//                 password matches, 401 when it does not
//   otp           'after'  sign-in answers 200 with a second-factor step, the page shows a one-time-code field
//                 'before' the login page itself carries a one-time-code field
//   probeStatus   403 (the exact MEMBER_RESTRICTED body, default) or 200 (an unrestricted account)
//   busy          every page polls /api/ping, so the network never goes idle (the live board's worst case)
//   disabledPassword  the password field is disabled, so typing into it can only time out
// The server never keeps a typed value: it records only whether the password matched.
const http = require('node:http');
const crypto = require('node:crypto');

const RESTRICTED = Object.freeze({ error: 'Not available for your access level', code: 'MEMBER_RESTRICTED' });
const LOGGED_IN_TEXT = 'New task';
const PATHS = Object.freeze({
  app: '/PAR/inbox',
  login: '/auth',
  signIn: '/api/auth/sign-in/email',
  me: '/api/me',
  probe: '/api/companies/c1/timeline',
  ping: '/api/ping'
});

const poll = (busy) => (busy ? `<script>setInterval(() => fetch('${PATHS.ping}').catch(() => {}), 300);</script>` : '');

function appPage({ busy }) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Fixture board</title></head><body>
<div id="root">Loading</div>
<script>
fetch('${PATHS.me}', { credentials: 'same-origin' }).then((r) => {
  if (r.status !== 200) { location.replace('${PATHS.login}'); return; }
  document.getElementById('root').innerHTML = '<h1>Inbox</h1><button type="button">${LOGGED_IN_TEXT}</button>';
});
</script>${poll(busy)}</body></html>`;
}

function loginPage({ busy, otp, disabledPassword }) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head><body>
<main id="main"><h1>Sign in</h1>
<form id="f" method="post" action="${PATHS.signIn}">
  <input name="email" type="email" autocomplete="username">
  <input name="password" type="password" autocomplete="current-password"${disabledPassword ? ' disabled' : ''}>
  ${otp === 'before' ? '<input name="code" inputmode="numeric" autocomplete="one-time-code">' : ''}
  <button type="submit">Sign in</button>
</form>
<p id="msg"></p></main>
<script>
const f = document.getElementById('f');
f.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const r = await fetch('${PATHS.signIn}', {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: f.elements.email.value, password: f.elements.password.value })
  });
  if (r.ok) {
    const j = await r.json().catch(() => ({}));
    if (j.twoFactorRedirect) {
      document.getElementById('main').innerHTML = '<h1>Two-factor code</h1><input name="code" inputmode="numeric" autocomplete="one-time-code">';
      return;
    }
    location.href = '${PATHS.app}';
    return;
  }
  document.getElementById('msg').textContent = r.status === 401 ? 'Invalid email or password' : 'Something went wrong';
});
</script>${poll(busy)}</body></html>`;
}

function readBody(req, cap = 16 * 1024) {
  return new Promise((resolve) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => { n += c.length; if (n <= cap) chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function sidOf(req) {
  const m = /(?:^|;\s*)sid=([a-f0-9]{32})/.exec(String(req.headers.cookie || ''));
  return m ? m[1] : null;
}

// Starts the site on 127.0.0.1 and a free port. `user` and `password` are what the site accepts.
// Answers { origin, urls, calls, close }; `calls` counts what reached the server.
async function startFixtureSite({ user, password, signInStatus = null, otp = null, probeStatus = 403, busy = false, disabledPassword = false } = {}) {
  const sessions = new Set();
  const calls = { signIn: [], probe: [], me: 0, app: 0, login: 0 };
  const send = (res, status, type, body, headers = {}) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
    res.end(body);
  };
  const json = (res, status, obj, headers) => send(res, status, 'application/json', JSON.stringify(obj), headers);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const sid = sidOf(req);
    const loggedIn = sid !== null && sessions.has(sid);
    if (req.method === 'GET' && url.pathname === PATHS.app) { calls.app++; return send(res, 200, 'text/html', appPage({ busy })); }
    if (req.method === 'GET' && url.pathname === PATHS.login) { calls.login++; return send(res, 200, 'text/html', loginPage({ busy, otp, disabledPassword })); }
    if (req.method === 'GET' && url.pathname === PATHS.me) { calls.me++; return loggedIn ? json(res, 200, { user: 'qa' }) : json(res, 401, { error: 'Unauthorized' }); }
    if (req.method === 'GET' && url.pathname === PATHS.ping) return json(res, 200, { ok: true });
    if (req.method === 'POST' && url.pathname === PATHS.signIn) {
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
      const matched = body.email === user && body.password === password;
      body = null; // never kept
      if (Number.isInteger(signInStatus)) {
        calls.signIn.push({ status: signInStatus, matched });
        return json(res, signInStatus, { error: 'Bad gateway' });
      }
      if (!matched) {
        calls.signIn.push({ status: 401, matched });
        return json(res, 401, { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' });
      }
      if (otp === 'after') {
        calls.signIn.push({ status: 200, matched, twoFactor: true });
        return json(res, 200, { twoFactorRedirect: true });
      }
      const s = crypto.randomBytes(16).toString('hex');
      sessions.add(s);
      calls.signIn.push({ status: 200, matched });
      return json(res, 200, { token: 'fixture', user: { email: user } }, { 'set-cookie': `sid=${s}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600` });
    }
    if (req.method === 'GET' && url.pathname === PATHS.probe) {
      calls.probe.push({ loggedIn });
      if (!loggedIn) return json(res, 401, { error: 'Unauthorized' });
      return probeStatus === 403 ? json(res, 403, RESTRICTED) : json(res, probeStatus, { items: [] });
    }
    return send(res, 404, 'text/plain', 'not found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const urls = Object.fromEntries(Object.entries(PATHS).map(([k, p]) => [k, origin + p]));
  return {
    origin, urls, calls,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); })
  };
}

// The fixture's own sites.json and policy, with the port filled in. The real sites.json is never touched.
function fixtureConfig({ origin, identity, agentId, mode = 'enforce' }) {
  const fill = (v) => JSON.parse(JSON.stringify(v).split('__ORIGIN__').join(origin));
  const sites = fill(require('./sites.json'));
  const svc = identity.split(':')[1];
  if (svc !== 'autologin-fixture') throw new Error('fixture identity must be pib:autologin-fixture');
  sites.autoLogin[identity].mode = mode;
  const policy = { version: 1, agents: { [agentId]: { identities: [identity] } }, identities: {} };
  return { sites, policy };
}

module.exports = { startFixtureSite, fixtureConfig, RESTRICTED, LOGGED_IN_TEXT, PATHS };
