'use strict';
const ISSUE_RE = /^[A-Z]+-\d+$/;
const EXIT = { USAGE: 2, REFUSED_BY_POLICY: 7 };
// Each of the two calls (request and body) answers within this, so `open` keeps inside its 50 s deadline
// (PAR-16250 "Time"). A call that runs out is aborted and the command is refused as `fetch_timeout`.
const AUTH_FETCH_TIMEOUT_MS = 3000;

class AuthTimeout extends Error {}

// Runs `fn(signal)` and answers within `ms`: the signal aborts the fetch, and a timer answers even when the
// fetch ignores the signal. The late result is caught, so it never becomes an unhandled rejection.
async function bounded(fn, ms) {
  const ac = new AbortController();
  let timer;
  const late = Promise.resolve().then(() => fn(ac.signal));
  late.catch(() => {});
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => { ac.abort(); reject(new AuthTimeout('auth fetch timeout')); }, ms);
  });
  try {
    return await Promise.race([late, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function authenticate({ token, issue } = {}, { fetch, apiBase, timeoutMs = AUTH_FETCH_TIMEOUT_MS } = {}) {
  if (!token || typeof token !== 'string') return { exit: EXIT.USAGE, ok: false, reason: 'no_token' };
  if (!issue || !ISSUE_RE.test(issue)) return { exit: EXIT.USAGE, ok: false, reason: 'invalid_issue' };
  const get = (url) => bounded(async (signal) => {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal });
    return { ok: res.ok, body: res.ok ? await res.json() : null };
  }, timeoutMs);
  try {
    const agentReq = await get(`${apiBase}/api/agents/me`);
    if (!agentReq.ok) return { exit: EXIT.REFUSED_BY_POLICY, ok: false, reason: 'agent_auth_failed' };
    const agent = agentReq.body;
    const issueReq = await get(`${apiBase}/api/issues/${issue}`);
    if (!issueReq.ok) return { exit: EXIT.REFUSED_BY_POLICY, ok: false, reason: 'issue_not_found' };
    const issueData = issueReq.body;
    if (agent.companyId !== issueData.companyId) return { exit: EXIT.REFUSED_BY_POLICY, ok: false, reason: 'company_mismatch' };
    return { ok: true, agentId: agent.id, companyId: agent.companyId, issue: issueData };
  } catch (e) {
    return { exit: EXIT.REFUSED_BY_POLICY, ok: false, reason: e instanceof AuthTimeout ? 'fetch_timeout' : 'fetch_error' };
  }
}

module.exports = { authenticate, ISSUE_RE, AUTH_FETCH_TIMEOUT_MS };
