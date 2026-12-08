'use strict';
// Automatic login (PAR-16250). M1a: the `autoLogin` config validator, the deny list in code, the attempt
// state file with its limits and stop mark, the outcome classifier, and the audit line writer; these parts
// handle config, times and fixed outcome words only. M1c: the login step `open` calls (createLoginStep),
// the only part that reads a credential, once per recorded attempt.
const { parseIdentity, originsFor } = require('./policy.cjs');

const MODES = Object.freeze(['off', 'observe', 'enforce']);
const DEFAULT_STATE_FILE = '/var/lib/pib-browser/autologin.json';
const DEFAULT_AUDIT_LOG = '/var/lib/pib-browser/autologin-audit.log';
const AUDIT_MAX_BYTES = 1024 * 1024;
const HOUR_MS = 60 * 60_000;
const WEEK_MS = 7 * 24 * HOUR_MS;
const MAX_PER_HOUR = 1;
const MAX_PER_WEEK = 3;

// ---------------------------------------------------------------------------------------------------------
// Deny list in code. Checked at config load and again before every attempt (M1c), against the identity and
// every origin the identity may reach. It cannot be complete; the root-placed credential file, the origin
// wall and the page checks are the real defences.
const AUTO_LOGIN_DENY = Object.freeze({
  identities: Object.freeze(['pib:paperclip']),
  identityKinds: Object.freeze(['client']),
  siteKeys: Object.freeze(['meta', 'google-ads', 'search-console', 'linkedin']),
  hostSuffixes: Object.freeze([
    // Large identity providers
    'google.com', 'facebook.com', 'meta.com', 'instagram.com', 'linkedin.com', 'cloudflare.com',
    'microsoft.com', 'live.com', 'apple.com', 'github.com',
    // Payment and accounting providers
    'stripe.com', 'paypal.com', 'payfast.co.za', 'payfast.io', 'xero.com',
    // South African banks
    'fnb.co.za', 'standardbank.co.za', 'absa.co.za', 'nedbank.co.za', 'capitecbank.co.za', 'investec.com',
    'tymebank.co.za', 'discovery.bank'
  ])
});

function hostDenied(host) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  if (!h) return true;
  return AUTO_LOGIN_DENY.hostSuffixes.some((s) => h === s || h.endsWith('.' + s));
}

// `{ denied: false }` or `{ denied: true, reason }`, reason one of identity | client | site | host | origin.
// An origin that does not parse is denied: the list fails closed.
function checkDeny({ identity, origins = [] }) {
  if (typeof identity !== 'string') return { denied: true, reason: 'identity' };
  if (AUTO_LOGIN_DENY.identities.includes(identity)) return { denied: true, reason: 'identity' };
  const p = parseIdentity(identity);
  if (!p) return { denied: true, reason: 'identity' };
  if (AUTO_LOGIN_DENY.identityKinds.includes(p.kind) || identity.startsWith('client:')) return { denied: true, reason: 'client' };
  if (AUTO_LOGIN_DENY.siteKeys.includes(p.svc)) return { denied: true, reason: 'site' };
  for (const o of origins) {
    let host;
    try { host = new URL(o).hostname; } catch (e) { return { denied: true, reason: 'origin' }; }
    if (hostDenied(host)) return { denied: true, reason: 'host' };
  }
  return { denied: false };
}

// ---------------------------------------------------------------------------------------------------------
// Validator for one `autoLogin` entry. Exactly these keys, so there is no place for a second factor or a
// password. Reasons are fixed words; a selector or URL value never goes into one.
const ENTRY_KEYS = Object.freeze(['mode', 'loginUrl', 'signInPath', 'user', 'password', 'submit', 'privilegeProbe']);
const ENTRY_REQUIRED = Object.freeze(['loginUrl', 'signInPath', 'user', 'password', 'submit', 'privilegeProbe']);
const PROBE_KEYS = Object.freeze(['url', 'status', 'bodyEquals']);
const MAX_SELECTOR = 200;
const MAX_BODY_KEYS = 8;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// `https:` anywhere, or `http://127.0.0.1` for the local test fixture. No user info in the URL.
function parseLoginUrl(s) {
  if (typeof s !== 'string' || s.length > 2000) return null;
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  if (u.username || u.password) return null;
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && u.hostname === '127.0.0.1') return u;
  return null;
}

const validSelector = (s) => typeof s === 'string' && s.trim().length > 0 && s.length <= MAX_SELECTOR;

function validateEntry(entry) {
  if (!isPlain(entry)) return { ok: false, reason: 'entry must be an object' };
  for (const k of Object.keys(entry)) if (!ENTRY_KEYS.includes(k)) return { ok: false, reason: 'unknown key' };
  for (const k of ENTRY_REQUIRED) if (!own(entry, k)) return { ok: false, reason: `missing ${k}` };
  const mode = own(entry, 'mode') ? entry.mode : 'off';
  if (!MODES.includes(mode)) return { ok: false, reason: 'mode invalid' };
  const login = parseLoginUrl(entry.loginUrl);
  if (!login) return { ok: false, reason: 'loginUrl invalid' };
  if (typeof entry.signInPath !== 'string' || !/^\/(?!\/)[^\s?#]*$/.test(entry.signInPath) || entry.signInPath.length > 500)
    return { ok: false, reason: 'signInPath invalid' };
  for (const k of ['user', 'password', 'submit']) if (!validSelector(entry[k])) return { ok: false, reason: `${k} invalid` };
  if (entry.user === entry.password) return { ok: false, reason: 'user and password are the same selector' };

  const probe = entry.privilegeProbe;
  if (!isPlain(probe)) return { ok: false, reason: 'privilegeProbe invalid' };
  for (const k of Object.keys(probe)) if (!PROBE_KEYS.includes(k)) return { ok: false, reason: 'unknown privilegeProbe key' };
  for (const k of PROBE_KEYS) if (!own(probe, k)) return { ok: false, reason: `missing privilegeProbe.${k}` };
  const probeUrl = parseLoginUrl(probe.url);
  // The probe is a same-origin fetch from the logged-in page, so it must share the login page's origin.
  if (!probeUrl || probeUrl.origin !== login.origin) return { ok: false, reason: 'privilegeProbe.url invalid' };
  if (!Number.isInteger(probe.status) || probe.status < 100 || probe.status > 599) return { ok: false, reason: 'privilegeProbe.status invalid' };
  const body = probe.bodyEquals;
  if (!isPlain(body)) return { ok: false, reason: 'privilegeProbe.bodyEquals invalid' };
  const bodyKeys = Object.keys(body);
  if (bodyKeys.length === 0 || bodyKeys.length > MAX_BODY_KEYS ||
      !bodyKeys.every((k) => ['string', 'number', 'boolean'].includes(typeof body[k])))
    return { ok: false, reason: 'privilegeProbe.bodyEquals invalid' };

  return {
    ok: true,
    entry: Object.freeze({
      mode,
      loginUrl: login.href,
      loginOrigin: login.origin,
      signInPath: entry.signInPath,
      user: entry.user,
      password: entry.password,
      submit: entry.submit,
      privilegeProbe: Object.freeze({ url: probeUrl.href, status: probe.status, bodyEquals: Object.freeze({ ...body }) })
    })
  };
}

// Loads `sites.autoLogin` at daemon start. Returns a Map identity -> frozen entry for every valid entry that
// passes the deny list. An invalid or denied entry is left out (that identity is off) with one log line.
// Never throws. With no `autoLogin` key the map is empty and the daemon behaves as today.
function loadAutoLogin({ sites, policy, logger = () => {} } = {}) {
  const out = new Map();
  const log = (line) => { try { logger(line); } catch (e) { /* logging never breaks start */ } };
  try {
    if (!isPlain(sites) || !own(sites, 'autoLogin')) return out;
    const all = sites.autoLogin;
    if (!isPlain(all)) { log('pib-browser: autoLogin ignored: must be an object'); return out; }
    for (const identity of Object.keys(all)) {
      const name = parseIdentity(identity) ? identity : '(invalid identity)';
      if (!parseIdentity(identity)) { log(`pib-browser: autoLogin ${name} disabled: identity invalid`); continue; }
      const v = validateEntry(all[identity]);
      if (!v.ok) { log(`pib-browser: autoLogin ${name} disabled: ${v.reason}`); continue; }
      const allowed = checkEntryAllowed({ identity, entry: v.entry, policy, sites });
      if (!allowed.ok) { log(`pib-browser: autoLogin ${name} disabled: ${allowed.reason}`); continue; }
      out.set(identity, v.entry);
    }
  } catch (e) {
    log('pib-browser: autoLogin ignored: config load failed');
    out.clear();
  }
  return out;
}

// Deny list plus origin wall for a validated entry: the identity, every origin it may reach, the login page
// and the probe. The login page must be one of the identity's own origins. Used at load and before every
// attempt (M1c step 2).
function checkEntryAllowed({ identity, entry, policy, sites }) {
  const origins = originsFor({ policy, sites, identity });
  if (!Array.isArray(origins) || !origins.includes(entry.loginOrigin)) return { ok: false, reason: 'loginUrl outside identity origins' };
  const d = checkDeny({ identity, origins: [...origins, entry.loginUrl, entry.privilegeProbe.url] });
  return d.denied ? { ok: false, reason: `denied (${d.reason})` } : { ok: true };
}

// ---------------------------------------------------------------------------------------------------------
// Outcomes. `stops`: the identity gets a stop mark. `rootOnly`: only root clears that mark.
const OUTCOMES = Object.freeze({
  logged_in: Object.freeze({ stops: false }),
  privilege_unconfirmed: Object.freeze({ stops: true, rootOnly: true }),
  rejected: Object.freeze({ stops: true }),
  challenge: Object.freeze({ stops: true }),
  unexpected_page: Object.freeze({ stops: true }),
  server_error: Object.freeze({ stops: false }),
  timeout: Object.freeze({ stops: false }),
  form_not_found: Object.freeze({ stops: false }),
  no_time: Object.freeze({ stops: false }),
  // A person took the screen (or a /release ran) after the attempt was recorded: it ends, it counts.
  handoff_open: Object.freeze({ stops: false })
});
const REJECTED_STATUS = new Set([401, 403, 429]);

// Privilege check, fails closed: true only when the answer's status equals `probe.status` and its body,
// parsed as JSON, is an object with exactly the configured keys and values. Anything else (another status,
// a redirect, an empty or unparseable body, an extra or missing key, no answer) is false.
// `answer` is `{ status, body }` with `body` a string (as fetched) or an already-parsed object.
const MAX_PROBE_BODY = 8 * 1024;
function privilegeMatches(answer, probe) {
  try {
    if (!isPlain(answer) || !isPlain(probe) || !isPlain(probe.bodyEquals)) return false;
    if (!Number.isInteger(answer.status) || answer.status !== probe.status) return false;
    let body = answer.body;
    if (typeof body === 'string') {
      if (body.length === 0 || body.length > MAX_PROBE_BODY) return false;
      body = JSON.parse(body);
    }
    if (!isPlain(body)) return false;
    const want = Object.keys(probe.bodyEquals);
    const got = Object.keys(body);
    if (want.length === 0 || got.length !== want.length) return false;
    return want.every((k) => own(body, k) && body[k] === probe.bodyEquals[k]);
  } catch (e) {
    return false;
  }
}

// Classifies what happened after submit. Inputs are facts the login step collected; every error has already
// been mapped to a flag, so no message reaches here.
//   challenge     a one-time-code field or CAPTCHA frame showed after submit
//   signInStatus  status of the response to `signInPath` (from the network log), or null when none
//   timedOut      the command deadline ran out before the step concluded
//   loggedIn      the logged-in text showed
//   privilegeOk   the privilege check matched exactly (true only on an exact match)
function classifyOutcome({ challenge = false, signInStatus = null, timedOut = false, loggedIn = false, privilegeOk = false } = {}) {
  if (challenge === true) return 'challenge';
  const status = Number.isInteger(signInStatus) ? signInStatus : null;
  if (status !== null && REJECTED_STATUS.has(status)) return 'rejected';
  if (status !== null && status >= 500 && status <= 599) return 'server_error';
  if (timedOut === true) return 'timeout';
  if (status === null) return 'server_error';
  if (status >= 200 && status <= 299 && loggedIn === true) return privilegeOk === true ? 'logged_in' : 'privilege_unconfirmed';
  return 'unexpected_page';
}

// ---------------------------------------------------------------------------------------------------------
// Attempt state, `/var/lib/pib-browser/autologin.json` (0600):
//   { v: 1, identities: { [identity]: { attempts: [iso], lastOutcome, lastAt, stopped: null | { reason, at } } } }
// Missing file: empty state. Unreadable or corrupt: refuse (the opposite of waiting.cjs). Failed write: no
// attempt. Clearing a stop mark never removes attempt times; they only age out after 7 days.
function emptyState() { return { v: 1, identities: {} }; }

function validIso(s) { return typeof s === 'string' && Number.isFinite(Date.parse(s)); }

function validStateShape(j) {
  if (!isPlain(j) || j.v !== 1 || !isPlain(j.identities)) return false;
  for (const id of Object.keys(j.identities)) {
    const e = j.identities[id];
    if (!isPlain(e) || !Array.isArray(e.attempts) || !e.attempts.every(validIso)) return false;
    if (e.lastOutcome !== undefined && e.lastOutcome !== null && !own(OUTCOMES, e.lastOutcome)) return false;
    if (e.lastAt !== undefined && e.lastAt !== null && !validIso(e.lastAt)) return false;
    if (e.stopped !== undefined && e.stopped !== null &&
        !(isPlain(e.stopped) && own(OUTCOMES, e.stopped.reason) && validIso(e.stopped.at))) return false;
  }
  return true;
}

function createAutoLoginState({ file = DEFAULT_STATE_FILE, fs = require('node:fs'), now = () => Date.now(), logger = () => {} } = {}) {
  // Stop marks whose write failed: held in memory so a failed write never lifts a stop for this daemon's life.
  const memStops = new Map();
  let inFlight = null;
  let tmpSeq = 0;
  const log = (line) => { try { logger(line); } catch (e) { /* never breaks */ } };

  function read() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, state: emptyState() };
      log(`pib-browser: autologin state unreadable: ${e?.code || 'Error'}`);
      return { ok: false, reason: 'state_unreadable' };
    }
    let j;
    try { j = JSON.parse(raw); } catch (e) { j = null; }
    if (!validStateShape(j)) {
      log('pib-browser: autologin state corrupt');
      return { ok: false, reason: 'state_corrupt' };
    }
    return { ok: true, state: j };
  }

  function write(state) {
    const cutoff = now() - WEEK_MS;
    for (const id of Object.keys(state.identities)) {
      const e = state.identities[id];
      e.attempts = e.attempts.filter((t) => Date.parse(t) > cutoff);
    }
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      log(`pib-browser: autologin state not written: ${e?.code || 'Error'}`);
      try { fs.rmSync(tmp, { force: true }); } catch (e2) { /* best effort */ }
      return false;
    }
  }

  const entryOf = (state, identity) => state.identities[identity] || { attempts: [], lastOutcome: null, lastAt: null, stopped: null };

  function limitsAllow(entry) {
    const t = now();
    const times = entry.attempts.map((s) => Date.parse(s));
    if (times.filter((x) => x > t - HOUR_MS).length >= MAX_PER_HOUR) return { ok: false, reason: 'hourly_limit' };
    if (times.filter((x) => x > t - WEEK_MS).length >= MAX_PER_WEEK) return { ok: false, reason: 'weekly_limit' };
    return { ok: true };
  }

  // Steps 3-4: may an attempt start for `identity`? Reads the state file every time.
  function check(identity) {
    if (inFlight !== null) return { ok: false, reason: 'attempt_running' };
    const r = read();
    if (!r.ok) return r;
    const entry = entryOf(r.state, identity);
    if (entry.stopped || memStops.has(identity)) return { ok: false, reason: 'stopped' };
    return limitsAllow(entry);
  }

  // Daemon-wide: one attempt at a time. Synchronous, so the caller can take it in the same tick as its last
  // screen check. Returns a release function, or null when an attempt is already running.
  function acquire(identity) {
    if (inFlight !== null) return null;
    const token = { identity };
    inFlight = token;
    return () => { if (inFlight === token) inFlight = null; };
  }

  // Step 9: write the attempt time. Re-reads and re-checks; returns ok only when the time is on disk.
  function recordAttempt(identity) {
    const r = read();
    if (!r.ok) return r;
    const entry = entryOf(r.state, identity);
    if (entry.stopped || memStops.has(identity)) return { ok: false, reason: 'stopped' };
    const lim = limitsAllow(entry);
    if (!lim.ok) return lim;
    entry.attempts = [...entry.attempts, new Date(now()).toISOString()];
    r.state.identities[identity] = entry;
    return write(r.state) ? { ok: true } : { ok: false, reason: 'state_write_failed' };
  }

  // After the attempt: last outcome, and the stop mark for a stopping outcome.
  function recordOutcome(identity, outcome) {
    const spec = own(OUTCOMES, outcome) ? OUTCOMES[outcome] : null;
    if (!spec) return { ok: false, reason: 'unknown_outcome' };
    const at = new Date(now()).toISOString();
    if (spec.stops) memStops.set(identity, { reason: outcome, at });
    const r = read();
    if (!r.ok) return r;
    const entry = entryOf(r.state, identity);
    entry.lastOutcome = outcome;
    entry.lastAt = at;
    if (spec.stops) entry.stopped = { reason: outcome, at };
    r.state.identities[identity] = entry;
    if (!write(r.state)) return { ok: false, reason: 'state_write_failed' };
    if (spec.stops) memStops.delete(identity); // now on disk
    return { ok: true, stopped: spec.stops };
  }

  // Clears a stop mark. `by: 'session'` (a later session check found the identity logged in) clears every
  // mark except `privilege_unconfirmed`; `by: 'root'` clears any. Attempt times are never touched.
  function clearStop(identity, { by } = {}) {
    if (by !== 'session' && by !== 'root') return { ok: false, reason: 'not_allowed' };
    const r = read();
    if (!r.ok) return r;
    const entry = r.state.identities[identity];
    const mem = memStops.get(identity);
    const mark = entry?.stopped || mem;
    if (!mark) return { ok: true, cleared: false };
    if (OUTCOMES[mark.reason]?.rootOnly && by !== 'root') return { ok: false, reason: 'root_only' };
    if (entry) {
      entry.stopped = null;
      if (!write(r.state)) return { ok: false, reason: 'state_write_failed' };
    }
    memStops.delete(identity);
    return { ok: true, cleared: true };
  }

  // For `/status` (M1c): `[{ identity, lastOutcome, lastAt, stopped }]`. Unreadable state reports null.
  function summary() {
    const r = read();
    if (!r.ok) return null;
    return Object.keys(r.state.identities).sort().map((identity) => {
      const e = r.state.identities[identity];
      return { identity, lastOutcome: e.lastOutcome || null, lastAt: e.lastAt || null, stopped: e.stopped?.reason || memStops.get(identity)?.reason || null };
    });
  }

  return { check, acquire, recordAttempt, recordOutcome, clearStop, summary, read, busy: () => inFlight !== null };
}

// ---------------------------------------------------------------------------------------------------------
// Audit: one JSON line per attempt and per observe-mode decision, appended to the audit log (0600, rotated
// at 1 MB) and printed to the journal. Built from an allow list: time, identity, issue, agent, mode,
// outcome, ms. Never a user name, a selector value, a URL or an error message. Never throws.
const AUDIT_WORDS = new Set([
  ...Object.keys(OUTCOMES), 'would_attempt',
  'stopped', 'hourly_limit', 'weekly_limit', 'attempt_running', 'state_unreadable', 'state_corrupt',
  'state_write_failed', 'denied', 'probe', 'screen_held'
]);

function createAuditLog({ path = DEFAULT_AUDIT_LOG, fs = require('node:fs'), clock = () => new Date(), journal = (line) => console.log(line) } = {}) {
  let chmodDone = false;
  function record({ identity, issue, agentId, mode, outcome, ms } = {}) {
    const line = JSON.stringify({
      ts: clock().toISOString(),
      event: 'autologin',
      identity: typeof identity === 'string' && parseIdentity(identity) ? identity : null,
      issue: typeof issue === 'string' && /^[A-Z]+-\d+$/.test(issue) ? issue : null,
      agent: typeof agentId === 'string' && /^[0-9a-f-]{36}$/i.test(agentId) ? agentId : null,
      mode: MODES.includes(mode) ? mode : null,
      outcome: AUDIT_WORDS.has(outcome) ? outcome : 'unknown',
      ms: Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null
    });
    try {
      try {
        if (fs.statSync(path).size >= AUDIT_MAX_BYTES) fs.renameSync(path, path + '.1');
      } catch (e) { /* missing file is fine */ }
      fs.appendFileSync(path, line + '\n', { mode: 0o600 });
      if (!chmodDone) { try { fs.chmodSync(path, 0o600); } catch (e) { /* best effort */ } chmodDone = true; }
    } catch (e) { /* the audit file must never break a command; the journal line below still goes out */ }
    try { journal(`pib-browser: ${line}`); } catch (e) { /* never breaks */ }
    return line;
  }
  return { record, path };
}

// ---------------------------------------------------------------------------------------------------------
// The login step (PAR-16250 M1c, "Order of one attempt"). The dispatcher calls it from `open` where the
// logged-in text did not show. It owns no session map and no lease: the dispatcher passes the guards in.
//
// Time ("Time"): one deadline for the whole command, 50 s from `dispatch()` entry. Every driver call gets
// the smaller of its own budget and the time left as its Playwright timeout, and a backstop a moment later
// in case the driver ignores it. The backstop is not a way to abandon work early: it ends only a call that
// already overran its own timeout.
const COMMAND_DEADLINE_MS = 50_000;
const DECISION_GOTO_MS = 30_000; // Playwright's default navigation timeout, now capped by the time left
const DECISION_WAIT_MS = 15_000; // the logged-in text, as `open` waits today
const TYPE_MS = 3_000; // fill user, fill password, click submit, together
const TEXT_MS = 15_000; // logged-in text after submit
const PRIVILEGE_MS = 12_000; // privilege check
const SLACK_MS = 2_000; // closing the context and answering
const MIN_LEFT_MS = TYPE_MS + TEXT_MS + PRIVILEGE_MS + SLACK_MS; // 32 s: an attempt starts only with this left
const BACKSTOP_GRACE_MS = 500;
const POLL_MS = 1_000;
const CLOSE_MS = 2_000;
const MAX_CREDENTIAL_BYTES = 4096;
const MAX_CREDENTIAL_VALUE = 1024;

// systemd `LoadCredential=autologin:/etc/pib-browser/credentials` gives every file of that directory to the
// service as `$CREDENTIALS_DIRECTORY/autologin_<file>`; root names the file `pib_paperclip-qa` for
// `pib:paperclip-qa`.
function credentialPath(dir, identity) {
  if (typeof dir !== 'string' || !dir || typeof identity !== 'string' || !parseIdentity(identity)) return null;
  return require('node:path').join(dir, `autologin_${identity.replace(/:/g, '_')}`);
}

// Runs one driver call and never lets its error out: the catch is attached when the promise is made, so a
// rejection that comes after the step ended (with whatever text the driver put in it) reaches nobody. Answers
// `{ ok: true, value }`, or `{ ok: false, timedOut }` with the original error kept only for the callers
// before the credential is read (they rethrow it so `open` answers as it does today).
function guarded(fn, ms) {
  let timer;
  let run;
  try { run = Promise.resolve(fn()); } catch (e) { run = Promise.reject(e); }
  const settled = run.then((value) => ({ ok: true, value }), (error) => ({ ok: false, timedOut: false, error }));
  settled.catch(() => {});
  const backstop = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, timedOut: true }), Math.max(1, ms));
  });
  return Promise.race([settled, backstop]).finally(() => clearTimeout(timer));
}

function timeoutError(what) {
  const e = new Error(`Timeout ${what} exceeded`);
  e.name = 'TimeoutError';
  return e;
}

function readCredential({ dir, identity, fs }) {
  const file = credentialPath(dir, identity);
  if (!file) return null;
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  try {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CREDENTIAL_BYTES) return null;
    const j = JSON.parse(raw);
    if (!isPlain(j) || Object.keys(j).length !== 2) return null;
    const ok = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_CREDENTIAL_VALUE;
    return ok(j.user) && ok(j.password) ? { user: j.user, password: j.password } : null;
  } catch (e) {
    return null;
  } finally {
    raw = null;
  }
}

function createLoginStep({
  entries = new Map(),
  state,
  audit,
  credentialsDir = null,
  fs = require('node:fs'),
  now = () => Date.now(),
  logger = () => {}
} = {}) {
  const log = (line) => { try { logger(line); } catch (e) { /* never breaks */ } };
  const statCredential = (identity) => {
    const file = credentialPath(credentialsDir, identity);
    if (!file) return false;
    try { return fs.statSync(file).isFile(); } catch (e) { return false; }
  };
  // Gate 1, checked once at daemon start: root placed a credential for this exact identity. LoadCredential
  // copies are fixed for the service's life, so a change needs a restart (as rotation does). An enforce
  // identity without one is off.
  const credentialAtStart = new Map();
  for (const [identity, entry] of entries) {
    if (entry.mode !== 'enforce') continue;
    const has = statCredential(identity);
    credentialAtStart.set(identity, has);
    if (!has) log(`pib-browser: autoLogin ${identity} off: no credential`);
  }

  // The entry `open` uses, or null: mode off, no entry, or enforce with no credential behave as today.
  function entryFor(identity) {
    const e = entries.get(identity);
    if (!e || e.mode === 'off') return null;
    if (e.mode === 'enforce' && credentialAtStart.get(identity) !== true) return null;
    return e;
  }

  const remaining = (deadline) => deadline - now();

  // Before the decision: load the logged-in page with the time left. A driver error goes out unchanged
  // (`open` sorts it as today); a driver that overran its timeout answers as a timeout.
  async function gotoBounded(ctx, url, deadline) {
    const ms = Math.max(1, Math.min(DECISION_GOTO_MS, remaining(deadline) - SLACK_MS));
    const r = await guarded(() => ctx.goto(url, { timeoutMs: ms }), ms + BACKSTOP_GRACE_MS);
    if (r.ok) return;
    throw r.timedOut ? timeoutError(`${ms}ms`) : r.error;
  }

  // The logged-out result as soon as the login page shows its password field, instead of 15 s for a text
  // that cannot come ("Time"). True only for `logged_in`.
  async function waitDecision(ctx, site, entry, deadline) {
    const ms = Math.max(1, Math.min(DECISION_WAIT_MS, remaining(deadline) - SLACK_MS));
    const r = await guarded(() => ctx.waitLoginOrLoggedIn({
      expect: site.loggedIn.expect, loginUrl: entry.loginUrl, passwordSelector: entry.password, timeoutMs: ms
    }), ms + BACKSTOP_GRACE_MS);
    if (r.ok) return r.value?.state === 'logged_in';
    if (r.timedOut) return false;
    throw r.error;
  }

  // A later session check found the identity logged in (a person logged in): its stop mark clears, except
  // `privilege_unconfirmed` (root only). Attempt times stay.
  function noteLoggedIn(identity) {
    const e = entries.get(identity);
    if (!e || e.mode !== 'enforce') return;
    try {
      const r = state.clearStop(identity, { by: 'session' });
      if (r?.cleared) log(`pib-browser: autoLogin ${identity} stop cleared (logged in)`);
    } catch (e2) { /* never breaks a session check */ }
  }

  // Step 5: the page the login would type into. Only counts, types and origins are read; nothing is typed.
  async function pageChecks(ctx, entry, deadline) {
    let url;
    try { url = new URL(ctx.url()); } catch (e) { return false; }
    const login = new URL(entry.loginUrl);
    if (url.origin !== login.origin || url.pathname !== login.pathname) return false;
    const ms = Math.max(1, Math.min(2_000, remaining(deadline) - SLACK_MS));
    const r = await guarded(() => ctx.inspectLoginForm({ user: entry.user, password: entry.password, submit: entry.submit }, { timeoutMs: ms }), ms + BACKSTOP_GRACE_MS);
    if (!r.ok || !isPlain(r.value)) return false;
    const f = r.value.fields || {};
    const one = (k) => f[k] && f[k].count === 1;
    return one('user') && one('password') && one('submit')
      && f.password.type === 'password' && f.user.type !== 'password'
      && r.value.passwordFields === 1
      && r.value.formActionSameOrigin === true
      && r.value.oneTimeCode === false && r.value.captcha === false;
  }

  // Status of the last response to `signInPath` on the login origin, from the network log (status only).
  // A failed request (status 0) counts as no response.
  function signInStatus(ctx, entry) {
    let list = [];
    try { list = typeof ctx.net === 'function' ? ctx.net() : []; } catch (e) { list = []; }
    let status = null;
    for (const n of Array.isArray(list) ? list : []) {
      try {
        const u = new URL(n.url);
        if (u.origin === entry.loginOrigin && u.pathname === entry.signInPath && String(n.method).toUpperCase() === 'POST') {
          status = Number.isInteger(n.status) && n.status > 0 ? n.status : null;
        }
      } catch (e) { /* not a URL */ }
    }
    return status;
  }

  const closeCtx = (ctx) => guarded(() => ctx.close(), CLOSE_MS);

  // Steps 9-14, after the guard is in the map. Every way out closes the context or hands it over.
  async function run({ identity, entry, ctx, site, deadline, screenHeld, handOver, finish }) {
    // 9. The attempt is on disk, or nothing happens.
    const rec = state.recordAttempt(identity);
    if (!rec.ok) {
      await closeCtx(ctx);
      finish(rec.reason, { record: false });
      return { owned: true, ok: false };
    }
    // 10. A person (or an unsigned /release) took the screen after step 8: stop before the credential.
    // Steps 8 and 9 run in one tick, so first give a request that already arrived (a /release) one turn of
    // the event loop to start its check; its lease.runCheck makes screenHeld() true.
    await new Promise((resolve) => setImmediate(resolve));
    if (screenHeld()) {
      await closeCtx(ctx);
      finish('handoff_open');
      return { owned: true, ok: false, reason: 'handoff_open' };
    }
    // 11. Credential read, fill user, fill password, click submit.
    let cred = readCredential({ dir: credentialsDir, identity, fs });
    if (!cred) {
      log(`pib-browser: autoLogin ${identity} credential unreadable`);
      await closeCtx(ctx);
      finish('unexpected_page');
      return { owned: true, ok: false };
    }
    const typeEnd = Math.min(now() + TYPE_MS, deadline - TEXT_MS - PRIVILEGE_MS - SLACK_MS);
    const act = (fn) => {
      const ms = Math.max(1, typeEnd - now());
      return guarded(() => fn(ms), ms + BACKSTOP_GRACE_MS);
    };
    let typed = await act((ms) => ctx.fill(entry.user, cred.user, { timeoutMs: ms }));
    if (typed.ok) typed = await act((ms) => ctx.fill(entry.password, cred.password, { timeoutMs: ms }));
    cred = null; // the value is dropped here, whatever happened
    if (typed.ok) typed = await act((ms) => ctx.click(entry.submit, undefined, { timeoutMs: ms }));
    if (!typed.ok) {
      await closeCtx(ctx);
      finish(typed.timedOut || typed.error?.name === 'TimeoutError' ? 'timeout' : 'unexpected_page');
      return { owned: true, ok: false };
    }

    // 12. Sign-in response and logged-in text. Ends early on a refusal, a server error or a challenge.
    const textEnd = Math.min(now() + TEXT_MS, deadline - PRIVILEGE_MS - SLACK_MS);
    let loggedIn = false;
    let challenge = false;
    let ranOut = false;
    for (;;) {
      const left = textEnd - now();
      if (left <= 0) { ranOut = true; break; }
      const ms = Math.min(POLL_MS, left);
      const w = await guarded(() => ctx.waitLoginOrLoggedIn({ expect: site.loggedIn.expect, timeoutMs: ms }), ms + BACKSTOP_GRACE_MS);
      if (w.ok && w.value?.state === 'logged_in') { loggedIn = true; break; }
      if (!w.ok && !w.timedOut) break; // the page or browser went away
      const st = signInStatus(ctx, entry);
      if (st !== null && (REJECTED_STATUS.has(st) || st >= 500)) break;
      const insp = await guarded(() => ctx.inspectLoginForm({}, { timeoutMs: 500 }), 500 + BACKSTOP_GRACE_MS);
      if (insp.ok && insp.value && (insp.value.oneTimeCode === true || insp.value.captcha === true)) { challenge = true; break; }
    }
    const status = signInStatus(ctx, entry);
    const violations = (() => { try { return ctx.violations(); } catch (e) { return []; } })();
    const walled = Array.isArray(violations) && violations.length > 0;

    // 13. Privilege check: an exact server answer, or nothing.
    let privilegeOk = false;
    if (loggedIn && !walled && status !== null && status >= 200 && status <= 299) {
      const ms = Math.max(1, Math.min(PRIVILEGE_MS, deadline - SLACK_MS - now()));
      const p = await guarded(() => ctx.fetchFromPage(entry.privilegeProbe.url, { timeoutMs: ms }), ms + BACKSTOP_GRACE_MS);
      privilegeOk = p.ok && isPlain(p.value) && !p.value.error && p.value.truncated !== true
        && privilegeMatches({ status: p.value.status, body: p.value.body }, entry.privilegeProbe);
    }
    let outcome = classifyOutcome({ challenge, signInStatus: status, timedOut: ranOut && status === null, loggedIn, privilegeOk });
    if (walled) outcome = 'unexpected_page';

    // 14. Network log cleared, session handed over.
    if (outcome === 'logged_in') {
      let cleared = false;
      try { ctx.clearNet(); cleared = true; } catch (e) { cleared = false; }
      if (cleared) {
        handOver(ctx);
        finish('logged_in');
        return { owned: true, ok: true };
      }
      outcome = 'unexpected_page';
    }
    if (outcome === 'privilege_unconfirmed') await guarded(() => ctx.clearSiteCookies(), CLOSE_MS);
    await closeCtx(ctx);
    finish(outcome);
    return { owned: true, ok: false, ...(walled ? { violation: violations[0] } : {}) };
  }

  // One attempt for an `open` whose logged-in text did not show. Answers:
  //   { owned: false }                         nothing taken over; the caller closes ctx and answers as today
  //   { owned: false, reason: 'handoff_open' } a person holds the screen (step 7)
  //   { owned: true, ok: true }                logged in; ctx is in the session map (handOver was called)
  //   { owned: true, ok: false, reason? }      ctx is closed; the caller answers session_expired (or handoff_open)
  // `screenHeld()` reads lease.busy() and handoffs.isOpen(identity); `loginInFlight` is the dispatcher's map.
  async function attempt({ identity, ctx, site, args, auth, issue, deadline, policy, sites, screenHeld, loginInFlight, handOver }) {
    const started = now();
    const entry = entryFor(identity);
    if (!entry) return { owned: false };
    const record = (outcome) => {
      try { audit.record({ identity, issue, agentId: auth?.agentId, mode: entry.mode, outcome, ms: now() - started }); } catch (e) { /* never breaks */ }
    };
    // 1. A probe marks intent: it never uses up an attempt.
    if (args && args.probe === true) { record('probe'); return { owned: false }; }
    // 2. Deny list and origins, again for this attempt.
    let allowed;
    try { allowed = checkEntryAllowed({ identity, entry, policy, sites }); } catch (e) { allowed = { ok: false }; }
    if (!allowed.ok) { record('denied'); return { owned: false }; }
    // 3-4. State readable, limits and stop mark allow it, no attempt running on the daemon.
    const chk = state.check(identity);
    if (!chk.ok) { record(chk.reason); return { owned: false }; }
    // 5-6. The page, then the time. Refused before typing: counts toward the limit, does not stop.
    let refused = null;
    if (!(await pageChecks(ctx, entry, deadline))) refused = 'form_not_found';
    else if (remaining(deadline) < MIN_LEFT_MS) refused = 'no_time';
    if (refused) {
      if (entry.mode === 'enforce') {
        const rec = state.recordAttempt(identity);
        if (rec.ok) state.recordOutcome(identity, refused);
      }
      record(refused);
      return { owned: false };
    }
    // 7 and 8 in one synchronous block: nothing can start a take-over between the check and the map entry.
    if (screenHeld()) { record('screen_held'); return { owned: false, reason: 'handoff_open' }; }
    if (entry.mode !== 'enforce') { record('would_attempt'); return { owned: false }; }
    const release = state.acquire(identity);
    if (!release) { record('attempt_running'); return { owned: false }; }
    let settle;
    const inFlight = new Promise((resolve) => { settle = resolve; });
    loginInFlight.set(identity, inFlight);

    const finish = (outcome, { record: keep = true } = {}) => {
      if (keep) {
        try { state.recordOutcome(identity, outcome); } catch (e) { /* the attempt time is already on disk */ }
      }
      record(outcome);
    };
    try {
      return await run({ identity, entry, ctx, site, deadline, screenHeld, handOver, finish });
    } catch (e) {
      // A fault in this module: fixed word, no message. The context must not stay open.
      await closeCtx(ctx);
      finish('unexpected_page');
      return { owned: true, ok: false };
    } finally {
      if (loginInFlight.get(identity) === inFlight) loginInFlight.delete(identity);
      release();
      settle();
    }
  }

  // GET /status: one row per configured identity; null with no `autoLogin` key (the field is left out).
  // Stats each enforce identity's credential; never reads it.
  function status() {
    if (entries.size === 0) return null;
    let summary = null;
    try { summary = state.summary(); } catch (e) { summary = null; }
    const byId = new Map((summary || []).map((s) => [s.identity, s]));
    return [...entries.keys()].sort().map((identity) => {
      const e = entries.get(identity);
      const s = byId.get(identity) || {};
      return {
        identity, mode: e.mode,
        lastOutcome: s.lastOutcome || null, lastAt: s.lastAt || null, stopped: s.stopped || null,
        ...(e.mode === 'enforce' ? { credential: statCredential(identity) } : {}),
        ...(summary === null ? { state: 'unreadable' } : {})
      };
    });
  }

  return { entryFor, gotoBounded, waitDecision, attempt, noteLoggedIn, status };
}

module.exports = {
  MODES,
  AUTO_LOGIN_DENY,
  OUTCOMES,
  COMMAND_DEADLINE_MS,
  MIN_LEFT_MS,
  credentialPath,
  createLoginStep,
  DEFAULT_STATE_FILE,
  DEFAULT_AUDIT_LOG,
  AUDIT_MAX_BYTES,
  HOUR_MS,
  WEEK_MS,
  checkDeny,
  validateEntry,
  loadAutoLogin,
  checkEntryAllowed,
  classifyOutcome,
  privilegeMatches,
  createAutoLoginState,
  createAuditLog
};
