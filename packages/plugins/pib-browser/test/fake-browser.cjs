'use strict';
function createFakeBrowser(graph = {}) {
  let lastCtx = null;
  function newContext({ origins = [], guard, viewport, record }) {
    let openViewport = viewport;
    let currentUrl = null;
    const violations = [];
    const performed = [];
    const parseUrl = (u) => { try { return new URL(u, currentUrl || 'https://example.com'); } catch (e) { return null; } };
    const checkGuard = (u, k) => {
      const p = parseUrl(u);
      if (!guard || guard(u, k)) return true;
      violations.push({ url: p?.href || u || 'unknown', kind: k });
      return false;
    };
    const goto = async (u) => {
      const p = parseUrl(u);
      if (!p) throw new Error(`Invalid URL: ${u}`);
      if (!checkGuard(p.href, 'navigation')) return;
      const page = graph[p.href];
      if (page?.redirect && !checkGuard(new URL(page.redirect, p.href).href, 'redirect')) return;
      if (page?.subresources) page.subresources.forEach(s => checkGuard(new URL(s, p.href).href, 'subresource'));
      currentUrl = p.href;
      performed.push({ cmd: 'goto', url: p.href });
    };
    const click = async (sel, txt) => {
      if (!currentUrl) throw new Error('No page loaded');
      const page = graph[currentUrl];
      if (page?.links?.[sel]) {
        const tgt = new URL(page.links[sel], currentUrl).href;
        if (checkGuard(tgt, 'link')) performed.push({ cmd: 'click', type: 'link', url: tgt });
      }
      if (page?.popups?.[sel]) {
        const tgt = new URL(page.popups[sel], currentUrl).href;
        if (checkGuard(tgt, 'popup')) performed.push({ cmd: 'click', type: 'popup', url: tgt });
      }
    };
    const drag = async (from, to) => { if (!currentUrl) throw new Error('No page loaded'); performed.push({ cmd: 'drag', from, to }); };
    const upload = async (sel, file) => { if (!currentUrl) throw new Error('No page loaded'); performed.push({ cmd: 'upload', selector: sel, file }); };
    const setViewport = async (vp) => { performed.push({ cmd: 'viewport', vp }); };
    const net = () => [{ time: '2026-01-01T10:00:00.000Z', method: 'GET', url: 'https://x.test/a?sig=SECRETSIG', status: 200 }];
    const text = async (sel) => (graph[currentUrl]?.text || '');
    const hasText = async (s) => { const p = graph[currentUrl]; return p ? (p.text || '').includes(s) : false; };
    const describe = async (sel) => graph[currentUrl]?.fields?.[sel] || { type: 'text', autocomplete: '' };
    const url = () => currentUrl;
    let closeCount = 0;
    const shot = async (p, opts = {}) => {
      if (!currentUrl) throw new Error('No page loaded');
      // Record redaction and capture in order
      if (opts.redactSelectors && opts.redactSelectors.length > 0) {
        performed.push({ cmd: 'redact', selectors: opts.redactSelectors });
      }
      performed.push({ cmd: 'capture', path: p, region: opts.region });
      return p;
    };
    const ctx = {
      goto, click, drag, upload, setViewport, net,
      select: async (sel, value) => { if (!currentUrl) throw new Error('No page loaded'); performed.push({ cmd: 'select', selector: sel, value }); },
      fill: async () => { if (!currentUrl) throw new Error('No page loaded'); },
      text, shot, hasText,
      describe, url,
      violations: () => violations, performed: () => performed,
      close: async () => { currentUrl = null; closeCount++; return record ? { video: record === true ? '/tmp/fake.webm' : record } : undefined; },
      _opened: { record: !!record },
      _closeCount: () => closeCount, openViewport: () => openViewport
    };
    lastCtx = ctx;
    return ctx;
  }
  return { newContext, lastContext: () => lastCtx };
}

// Scripted Chromium for the automatic login (PAR-16250 M1c). One profile per identity: `loggedIn` outlives a
// closed context, as cookies in a profile do. Every call goes into `s.events` in order. `s.hooks.<method>`
// replaces a method's behaviour (return a never-settling promise to hang it).
const FAKE_ORIGIN = 'https://paperclip.partnersinbiz.online';
function createLoginFakeBrowser({ origin = FAKE_ORIGIN, loginPath = '/auth', signInPath = '/api/auth/sign-in/email', expect = 'Inbox', password = 'right-password' } = {}) {
  const closedError = () => Object.assign(new Error('Target page, context or browser has been closed'), { name: 'TargetClosedError' });
  const s = {
    events: [],
    contexts: [],
    profiles: {},
    password,
    loginUrl: origin + loginPath,
    // inspectLoginForm answer for the login page (step 5)
    form: {
      fields: { user: { count: 1, type: 'email' }, password: { count: 1, type: 'password' }, submit: { count: 1, type: 'submit' } },
      passwordFields: 1, formAction: origin + loginPath, formActionSameOrigin: true, oneTimeCode: false, captcha: false
    },
    // After submit: sign-in status (null: no response), whether the logged-in text shows, a challenge page.
    afterSubmit: { status: 200, loggedIn: true, challenge: false },
    // Privilege check answer: an object, or a function (url) => answer/promise.
    privilege: { status: 403, body: JSON.stringify({ error: 'Not available for your access level', code: 'MEMBER_RESTRICTED' }), truncated: false },
    // Where a logged-out profile lands (the site's own login page by default).
    landing: null,
    violations: [],
    hooks: {}
  };
  const profile = (id) => (s.profiles[id] = s.profiles[id] || { loggedIn: false });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function newContext(opts = {}) {
    const { identity } = opts;
    const ev = (...e) => s.events.push(e);
    let currentUrl = null;
    let closed = false;
    let challenge = false;
    let typedPassword = null;
    let net = [];
    const live = () => { if (closed) throw closedError(); };
    const hook = (name, args, fallback) => (s.hooks[name] ? s.hooks[name](ctx, ...args) : fallback());
    const ctx = {
      identity, opts,
      goto: async (url, o) => {
        ev('goto', url, o && o.timeoutMs);
        return hook('goto', [url, o], async () => {
          live();
          currentUrl = profile(identity).loggedIn ? url : (s.landing || s.loginUrl);
          net.push({ time: '2026-12-03T10:00:00.000Z', method: 'GET', url: currentUrl, status: 200 });
        });
      },
      hasText: async (t) => { live(); ev('hasText'); return profile(identity).loggedIn && t === expect; },
      waitLoginOrLoggedIn: async (o = {}) => {
        ev('wait', o.loginUrl ? 'decision' : 'poll', o.timeoutMs);
        return hook('waitLoginOrLoggedIn', [o], async () => {
          live();
          if (profile(identity).loggedIn && o.expect === expect) return { state: 'logged_in' };
          if (o.loginUrl && currentUrl === o.loginUrl) return { state: 'logged_out' };
          await sleep(o.timeoutMs || 0);
          live();
          return { state: 'timeout' };
        });
      },
      inspectLoginForm: async (sel = {}, o) => {
        const forForm = Object.keys(sel).length > 0;
        ev('inspect', forForm ? 'form' : 'challenge');
        return hook('inspectLoginForm', [sel, o], async () => {
          live();
          if (forForm) return JSON.parse(JSON.stringify(s.form));
          return { fields: {}, passwordFields: 0, formAction: null, formActionSameOrigin: null, oneTimeCode: challenge, captcha: false };
        });
      },
      fill: async (selector, value, o) => {
        ev('fill', selector, value);
        if (!closed && selector === 'input[name=password]') typedPassword = value;
        return hook('fill', [selector, value, o], async () => { live(); });
      },
      click: async (selector, text, o) => {
        ev('click', selector);
        return hook('click', [selector, text, o], async () => {
          live();
          const a = s.afterSubmit;
          if (a.status !== null) net.push({ time: '2026-12-03T10:00:01.000Z', method: 'POST', url: origin + signInPath, status: a.status });
          challenge = a.challenge === true;
          if (a.status >= 200 && a.status <= 299 && a.loggedIn && typedPassword === s.password) profile(identity).loggedIn = true;
          typedPassword = null;
        });
      },
      fetchFromPage: async (url, o) => {
        ev('fetch', url, o && o.timeoutMs);
        return hook('fetchFromPage', [url, o], async () => {
          live();
          return typeof s.privilege === 'function' ? s.privilege(url) : { ...s.privilege };
        });
      },
      clearSiteCookies: async () => { ev('clearCookies'); live(); profile(identity).loggedIn = false; },
      clearNet: () => { ev('clearNet'); net = []; },
      net: () => net.slice(),
      text: async () => (profile(identity).loggedIn ? expect : 'Sign in'),
      describe: async () => ({ type: 'text', autocomplete: '' }),
      shot: async (p) => { live(); require('node:fs').writeFileSync(p, Buffer.from('fakepng')); return p; },
      url: () => currentUrl,
      violations: () => s.violations,
      close: async () => {
        ev('close');
        return hook('close', [], async () => { closed = true; });
      },
      isClosed: () => closed
    };
    s.contexts.push(ctx);
    ev('newContext', identity);
    return ctx;
  }
  return { s, newContext, profile };
}

module.exports = { createFakeBrowser, createLoginFakeBrowser, FAKE_ORIGIN };
