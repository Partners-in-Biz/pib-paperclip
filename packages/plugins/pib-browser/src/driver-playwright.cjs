'use strict';
const path = require('path');
const fs = require('fs');
const { createNetLog } = require('./netlog.cjs');

// How long goto lets the network settle after the document has loaded (PIB_BROWSER_SETTLE_MS).
// Playwright reads `timeout: 0` as "no timeout", so 0 here means "do not wait at all", never "wait for ever".
// Unset, empty, negative and non-numeric values give the default; the most is 30 s.
const DEFAULT_SETTLE_MS = 8000;
const MAX_SETTLE_MS = 30000;
function settleMs(env = {}) {
  const raw = env.PIB_BROWSER_SETTLE_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SETTLE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_SETTLE_MS;
  return Math.min(Math.floor(n), MAX_SETTLE_MS);
}

// Bound for one click or fill (PIB_BROWSER_ACTION_TIMEOUT_MS). Playwright's own default is 30 s and the old
// daemon waited 60 s. Playwright reads `timeout: 0` as "no timeout", so 0, empty, negative and non-numeric
// values give the default; the most is 60 s.
const DEFAULT_ACTION_MS = 15000;
const MAX_ACTION_MS = 60000;
function actionTimeoutMs(env = {}) {
  const raw = env.PIB_BROWSER_ACTION_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_ACTION_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_ACTION_MS;
  return Math.min(Math.floor(n), MAX_ACTION_MS);
}

// A caller's own timeout for one step (PAR-16267): a whole number of ms, at least 1 (Playwright reads 0 as
// "no timeout"), at most 60 s. Anything else means "not given": the step keeps its old default.
function stepTimeoutMs(v) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n) || n < 1) return null;
  return Math.min(Math.floor(n), MAX_ACTION_MS);
}

// Origin and path equal; query and fragment ignored. Unparseable URLs never match.
function sameOriginAndPath(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch (e) {
    return false;
  }
}

// Cookie domains the browser sends to these origins: each host itself, and the host and every parent of
// two or more labels with a leading dot. An IP address has no parents. null when no origin parses.
function cookieDomainPattern(origins) {
  const domains = new Set();
  for (const o of origins || []) {
    let host;
    try { host = new URL(o).hostname; } catch (e) { continue; }
    if (!host) continue;
    domains.add(host);
    if (/^[\d.]+$/.test(host) || host.startsWith('[')) continue;
    const labels = host.split('.');
    for (let i = 0; i <= labels.length - 2; i += 1) domains.add(`.${labels.slice(i).join('.')}`);
  }
  if (domains.size === 0) return null;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:${[...domains].map(esc).join('|')})$`, 'i');
}

// Login-form checks (PAR-16250 "MFA exclusion"). Hidden inputs ask nothing of the user (and ASP.NET's
// __RequestVerificationToken is one), so they are not counted as a one-time-code field.
const OTP_NAME_RE = /otp|totp|mfa|2fa|verification/i;
const CAPTCHA_RE = /captcha|turnstile|challenges\.cloudflare\.com|arkoselabs|funcaptcha|geetest/i;
const CAPTCHA_CONTAINERS = '.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]';
function isOneTimeCodeInput({ type, autocomplete, name, id } = {}) {
  if (String(type || '').toLowerCase() === 'hidden') return false;
  if (String(autocomplete || '').toLowerCase().split(/\s+/).includes('one-time-code')) return true;
  return OTP_NAME_RE.test(String(name || '')) || OTP_NAME_RE.test(String(id || ''));
}

// fetchFromPage: the body is capped (bytes). The whole call answers within its timeout: the in-page
// fetch aborts FETCH_MARGIN_MS before it, and a backstop in Node answers `timeout` at it if the page
// itself never returns.
const FETCH_BODY_CAP = 4096;
const DEFAULT_FETCH_MS = 12000;
const FETCH_MARGIN_MS = 250;

// Runs inside the page (serialised by Playwright): no closure variables.
async function inPageFetch({ url, timeoutMs, cap }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { credentials: 'same-origin', redirect: 'manual', signal: ac.signal, headers: { accept: 'application/json' } });
    if (res.type === 'opaqueredirect') return { status: 0, body: '', truncated: false, error: 'redirect' };
    let body = '';
    let truncated = false;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value.subarray(0, cap - n);
        n += chunk.length;
        body += dec.decode(chunk, { stream: true });
        if (n >= cap) { truncated = true; break; }
      }
      body += dec.decode();
      reader.cancel().catch(() => {});
    } else {
      const text = await res.text();
      truncated = text.length > cap;
      body = text.slice(0, cap);
    }
    return { status: res.status, body, truncated };
  } catch (e) {
    return { status: 0, body: '', truncated: false, error: ac.signal.aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

// Chromium must not offer to save, or save, the password the daemon types (PAR-16250 "Redaction").
// Written into the profile before launch; an unreadable Preferences file refuses the launch instead of
// guessing.
function disablePasswordSavingIn(profilePath) {
  const dir = path.join(profilePath, 'Default');
  const file = path.join(dir, 'Preferences');
  fs.mkdirSync(dir, { recursive: true });
  let prefs = {};
  if (fs.existsSync(file)) {
    try {
      prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      prefs = null;
    }
    if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
      const err = new Error('profile preferences unreadable');
      err.code = 'PROFILE_PREFS';
      throw err;
    }
  }
  prefs.credentials_enable_service = false;
  const profile = prefs.profile && typeof prefs.profile === 'object' && !Array.isArray(prefs.profile) ? prefs.profile : {};
  prefs.profile = { ...profile, password_manager_enabled: false };
  const tmp = `${file}.pib-${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(prefs), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The last "waiting for..." / status line of Playwright's call log: it says why an action could not run
// (element is not stable, <div> intercepts pointer events, element is not visible...). Selector text and
// page markup are dropped; the dispatcher also scrubs it.
function waitReasonOf(e) {
  const msg = String(e?.message || '');
  const i = msg.indexOf('Call log:');
  if (i === -1) return '';
  const lines = msg.slice(i).split('\n').slice(1)
    .map((l) => l.replace(/^\s*-\s*/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  // Progress lines of the retry loop say nothing about the cause: skip them and take the last diagnostic.
  const noise = /^(retrying\b|attempting\b|waiting \d+\s*ms\b|waiting for .* to be |scrolling\b|done scrolling|.* is visible, enabled and stable|locator resolved to\b|waiting for locator\b|performing\b|forcing\b)/i;
  const diag = lines.filter((l) => !noise.test(l));
  const last = diag.slice(-1)[0] || '';
  // "<div id="c" class="x"></div> intercepts pointer events" -> "<div> intercepts pointer events": tag name only.
  return last.replace(/<([a-zA-Z][\w-]*)\b[^>]*>(?:[^<]*<\/[a-zA-Z][\w-]*>)?/g, '<$1>').slice(0, 200);
}

// Run one action with the bounded timeout; a timeout carries the reason on the error.
async function bounded(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e && !isClosedTargetError(e) && (e.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(String(e.message || '')))) {
      const reason = waitReasonOf(e);
      if (reason) e.waitReason = reason;
    }
    throw e;
  }
}

// A dead page, context or browser. Never swallow it: the dispatcher sorts it into `browser_closed` and drops the session.
function isClosedTargetError(e) {
  return e?.name === 'TargetClosedError'
    || /Target page, context or browser has been closed|Browser has been closed|browser has disconnected/i.test(String(e?.message || ''));
}

function createPlaywrightBrowser({ playwright, env = {}, profileRoot, displayPool = null } = {}) {
  const pw = playwright || require('playwright-core');
  const defaultProfileRoot = profileRoot || env.PIB_BROWSER_PROFILES || '/var/lib/pib-browser/profiles';

  function sanitizeIdentity(identity) {
    return (identity || 'default')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .slice(0, 255);
  }

  function stripQueryFragment(url) {
    try {
      const u = new URL(url);
      return u.origin + u.pathname;
    } catch (e) {
      return url;
    }
  }

  return {
    // loginTools: add the methods the automatic login step needs (waitLoginOrLoggedIn, inspectLoginForm,
    // fetchFromPage, clearSiteCookies, clearNet). Off by default, so an ordinary session's context has
    // exactly the keys it had before. disablePasswordSaving: turn Chromium's password saving off in the
    // profile before launch (the enforce identity only).
    newContext({ origins = [], guard, identity, viewport, record = false, loginTools = false, disablePasswordSaving = false }) {
      const netLog = createNetLog();
      let context = null;
      let page = null;
      let displayLease = null;
      let videoDir = null;
      const violations = [];
      let initialized = false;

      const checkGuard = (url, kind) => {
        if (!guard(url, kind)) {
          violations.push({ url: stripQueryFragment(url), kind });
          return false;
        }
        return true;
      };

      const init = async () => {
        if (initialized) return;
        initialized = true;

        const profilePath = path.join(
          defaultProfileRoot,
          sanitizeIdentity(identity)
        );

        if (!fs.existsSync(profilePath)) {
          fs.mkdirSync(profilePath, { recursive: true });
        }
        if (disablePasswordSaving) {
          try {
            disablePasswordSavingIn(profilePath);
          } catch (e) {
            initialized = false;
            throw e;
          }
        }

        const headless = env.PIB_BROWSER_HEADLESS !== '0';
        if (!headless && displayPool) {
          try {
            displayLease = await displayPool.acquire();
          } catch (e) {
            // Fall back to the daemon's default display if per-session Xvfb cannot start.
            displayLease = null;
          }
        }

        if (record) {
          videoDir = require('./record.cjs').makeRecordDir({ env, fs });
        }
        try {
          context = await pw.chromium.launchPersistentContext(profilePath, {
            headless,
            executablePath: env.PIB_BROWSER_CHROMIUM || undefined,
            acceptDownloads: false,
            serviceWorkers: 'block',
            permissions: env.PIB_BROWSER_FAKE_MIC === '1' ? ['microphone'] : [],
            args: env.PIB_BROWSER_FAKE_MIC === '1'
              ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
              : [],
            ...(displayLease ? { env: { ...process.env, ...env, DISPLAY: displayLease.display } } : {}),
            ...(env.PIB_BROWSER_MOBILE === '1'
              ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
                  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
              : {}),
            ...(viewport ? { viewport } : {}),
            ...(record ? { recordVideo: { dir: videoDir, size: viewport || (env.PIB_BROWSER_MOBILE === '1' ? { width: 390, height: 844 } : { width: 1280, height: 720 }) } } : {})
          });
        } catch (e) {
          if (displayLease) {
            const lease = displayLease;
            displayLease = null;
            try { await lease.release(); } catch (relErr) {}
          }
          const err = new Error(e.message);
          err.code = 'NO_BROWSER';
          throw err;
        }

        let pages = context.pages();
        if (pages.length === 0) {
          page = await context.newPage();
        } else {
          page = pages[0];
        }

        await context.route('**/*', (route) => {
          const url = route.request().url();
          let scheme;
          try {
            scheme = new URL(url).protocol;
          } catch (e) {
            scheme = '';
          }

          // Swallow route errors: a request still in flight when the page or context
          // closes rejects, and an unhandled rejection would kill the daemon (PAR-9187).
          const safe = (fn) => {
            try { return Promise.resolve(fn()).catch(() => {}); } catch (e) { return Promise.resolve(); }
          };
          if (!['http:', 'https:'].includes(scheme) && url !== 'about:blank') {
            checkGuard(url, 'request');
            return safe(() => route.abort());
          } else if (checkGuard(url, 'request')) {
            return safe(() => route.continue());
          } else {
            return safe(() => route.abort());
          }
        });

        context.on('page', (popup) => {
          const url = popup.url();
          if (!checkGuard(url, 'popup')) {
            Promise.resolve().then(() => popup.close()).catch(() => {});
          }
        });

        // Network log: method, URL, status only. Redaction happens in createNetLog.
        context.on('response', (res) => {
          try { netLog.add({ url: res.url(), method: res.request().method(), status: res.status() }); } catch (e) {}
        });
        context.on('requestfailed', (req) => {
          try { netLog.add({ url: req.url(), method: req.method(), status: 0 }); } catch (e) {}
        });

        page.on('framenavigated', (frame) => {
          if (frame === page.mainFrame()) {
            const url = page.url();
            checkGuard(url, 'navigation');
          }
        });
      };

      const ensureInitialized = async () => {
        if (!initialized) {
          await init();
        }
      };

      const ctx = {
        // opts.timeoutMs (PAR-16267): the navigation's own timeout, and the settle wait is capped at the time
        // left. Without it the navigation keeps Playwright's default, as before.
        goto: async (url, opts = {}) => {
          await ensureInitialized();
          const limit = stepTimeoutMs(opts && opts.timeoutMs);
          const started = Date.now();
          // A live board never goes network-idle (polling, event streams). Waiting for "networkidle" alone
          // timed out on a healthy, logged-in page and was reported as an expired session (2026-11-12).
          // Load the document, then give the network a bounded moment to settle.
          await page.goto(url, limit ? { waitUntil: 'domcontentloaded', timeout: limit } : { waitUntil: 'domcontentloaded' });
          let settle = settleMs(env);
          if (limit) settle = Math.min(settle, Math.max(0, limit - (Date.now() - started)));
          if (settle > 0 && typeof page.waitForLoadState === 'function') {
            await page.waitForLoadState('networkidle', { timeout: settle }).catch((e) => {
              if (isClosedTargetError(e)) throw e;
            });
          }
        },

        setViewport: async (vp) => {
          await ensureInitialized();
          await page.setViewportSize(vp);
        },

        net: () => netLog.entries(),

        drag: async (from, to) => {
          await ensureInitialized();
          await page.locator(from).dragTo(page.locator(to));
        },

        // A file input takes the file directly; any other target is clicked and answers with a file chooser.
        upload: async (selector, file) => {
          await ensureInitialized();
          const loc = page.locator(selector);
          const isFileInput = await loc.evaluate((el) => el.tagName === 'INPUT' && el.type === 'file');
          if (isFileInput) {
            await loc.setInputFiles(file);
          } else {
            const [chooser] = await Promise.all([page.waitForEvent('filechooser'), loc.click()]);
            await chooser.setFiles(file);
          }
        },

        click: async (selector, text, opts = {}) => {
          await ensureInitialized();
          let locator = page.locator(selector);
          if (text) {
            locator = locator.filter({ hasText: text });
          }
          const timeout = stepTimeoutMs(opts.timeoutMs) || actionTimeoutMs(env);
          await bounded(() => locator.click({ timeout, ...(opts.force ? { force: true } : {}) }));
        },

        // Short read of the click target's label for the destructive-word check.
        // Returns '' when the target is missing; never waits the full action timeout.
        label: async (selector, text) => {
          await ensureInitialized();
          let locator = page.locator(selector);
          if (text) {
            locator = locator.filter({ hasText: text });
          }
          if ((await locator.count()) === 0) return '';
          const first = locator.first();
          const opts = { timeout: 2000 };
          const parts = await Promise.all([
            first.getAttribute('aria-label', opts).catch(() => null),
            first.getAttribute('title', opts).catch(() => null),
            first.getAttribute('value', opts).catch(() => null),
            first.innerText(opts).then((t) => t.slice(0, 200)).catch(() => null)
          ]);
          return parts.filter(Boolean).join(' ');
        },

        // Native <select>: match by label first, fall back to value.
        select: async (selector, value) => {
          await ensureInitialized();
          const loc = page.locator(selector);
          try {
            await loc.selectOption({ label: value }, { timeout: 3000 });
          } catch (e) {
            await loc.selectOption({ value });
          }
        },

        fill: async (selector, value, opts = {}) => {
          await ensureInitialized();
          const timeout = stepTimeoutMs(opts.timeoutMs) || actionTimeoutMs(env);
          await bounded(() => page.locator(selector).fill(value, { timeout, ...(opts.force ? { force: true } : {}) }));
        },

        text: async (selector) => {
          await ensureInitialized();
          try {
            return await page.locator(selector).innerText();
          } catch (e) {
            return '';
          }
        },

        // timeoutMs > 0 re-reads the page until the text shows or the time is up: a single-page app renders
        // after the document has loaded. The default (0) is one read that throws as before. Inside a wait a
        // failed read is tried again, but a closed page, context or browser always throws.
        hasText: async (text, opts) => {
          await ensureInitialized();
          const timeoutMs = Math.max(0, Number(opts && opts.timeoutMs) || 0);
          if (timeoutMs === 0) {
            const bodyText = await page.locator('body').innerText();
            return bodyText.includes(text);
          }
          const deadline = Date.now() + timeoutMs;
          for (;;) {
            const remaining = Math.max(1, deadline - Date.now());
            let bodyText = '';
            try {
              bodyText = await page.locator('body').innerText({ timeout: remaining });
            } catch (e) {
              if (isClosedTargetError(e)) throw e;
            }
            if (bodyText.includes(text)) return true;
            if (Date.now() >= deadline) return false;
            await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
          }
        },

        describe: async (selector) => {
          await ensureInitialized();
          const element = page.locator(selector).first();
          const type = (await element.getAttribute('type')) || 'text';
          const autocomplete = (await element.getAttribute('autocomplete')) || '';
          return { type, autocomplete };
        },

        url: () => {
          if (!page) throw new Error('Context not initialized');
          return page.url();
        },

        shot: async (shotPath, opts = {}) => {
          await ensureInitialized();
          const screenshotOpts = {
            path: shotPath,
            fullPage: false,
            maskColor: '#000000'
          };

          if (opts.redactSelectors && opts.redactSelectors.length > 0) {
            screenshotOpts.mask = opts.redactSelectors.map(s => page.locator(s));
          }

          if (opts.region) {
            screenshotOpts.clip = {
              x: opts.region.x,
              y: opts.region.y,
              width: opts.region.w,
              height: opts.region.h
            };
          }

          await page.screenshot(screenshotOpts);
          return shotPath;
        },

        close: async () => {
          let video = null;
          try {
            if (context) {
              const rec = videoDir && page && page.video ? page.video() : null;
              await context.close();
              if (rec) {
                video = await rec.path();
                try { fs.chmodSync(video, 0o660); } catch (e) {}
              }
              context = null;
              page = null;
            }
          } finally {
            if (displayLease) {
              const lease = displayLease;
              displayLease = null;
              try { await lease.release(); } catch (e) {}
            }
          }
          return video ? { video } : undefined;
        },

        violations: () => violations
      };

      Object.defineProperty(ctx, 'display', {
        value: () => displayLease?.display || null,
        enumerable: false
      });

      if (!loginTools) return ctx;

      // Elements matching a selector, without waiting: count() never waits, unlike getAttribute on no match.
      const countOf = async (selector) => {
        try {
          return await page.locator(selector).count();
        } catch (e) {
          if (isClosedTargetError(e)) throw e;
          return 0;
        }
      };

      // PAR-16250 "Time": polls the logged-in text the way hasText does, and answers `logged_out` as soon
      // as the page is on loginUrl (origin and path) with the password field present. A closed page,
      // context or browser throws; anything else inside the wait is tried again until the time is up.
      ctx.waitLoginOrLoggedIn = async ({ expect, loginUrl, passwordSelector, timeoutMs } = {}) => {
        await ensureInitialized();
        const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
        for (;;) {
          const remaining = Math.max(1, deadline - Date.now());
          let bodyText = '';
          try {
            bodyText = await page.locator('body').innerText({ timeout: remaining });
          } catch (e) {
            if (isClosedTargetError(e)) throw e;
          }
          if (expect && bodyText.includes(expect)) return { state: 'logged_in' };
          if (loginUrl && passwordSelector && sameOriginAndPath(page.url(), loginUrl) && (await countOf(passwordSelector)) > 0) {
            return { state: 'logged_out' };
          }
          if (Date.now() >= deadline) return { state: 'timeout' };
          await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
        }
      };

      // PAR-16250 step 5 page checks, read without typing anything. `selectors` maps a name (user,
      // password, submit) to a selector; each answers its match count and the first match's `type`
      // (null when nothing matches; no wait). The form action is the password field's form, resolved
      // by the browser (an empty action resolves to the page URL); null when there is no such form.
      ctx.inspectLoginForm = async (selectors = {}, opts = {}) => {
        await ensureInitialized();
        const attrTimeout = stepTimeoutMs(opts.timeoutMs) || 2000;
        const fields = {};
        for (const [name, selector] of Object.entries(selectors)) {
          const count = await countOf(selector);
          let type = null;
          if (count > 0) {
            try {
              type = ((await page.locator(selector).first().getAttribute('type', { timeout: attrTimeout })) || 'text').toLowerCase();
            } catch (e) {
              if (isClosedTargetError(e)) throw e;
            }
          }
          fields[name] = { count, type };
        }
        const passwordFields = await countOf('input[type=password]');
        let formAction = null;
        if (selectors.password && fields.password && fields.password.count > 0) {
          try {
            formAction = await page.locator(selectors.password).first()
              .evaluate((el) => (el.form ? el.form.action : null), null, { timeout: attrTimeout });
          } catch (e) {
            if (isClosedTargetError(e)) throw e;
          }
        }
        let formActionSameOrigin = null;
        if (typeof formAction === 'string') {
          try {
            formActionSameOrigin = new URL(formAction, page.url()).origin === new URL(page.url()).origin;
          } catch (e) {
            formActionSameOrigin = false;
          }
        }
        let inputs = [];
        try {
          inputs = await page.locator('input').evaluateAll((els) => els.map((el) => ({
            type: el.getAttribute('type') || '', autocomplete: el.getAttribute('autocomplete') || '',
            name: el.getAttribute('name') || '', id: el.id || ''
          })));
        } catch (e) {
          if (isClosedTargetError(e)) throw e;
        }
        const oneTimeCode = Array.isArray(inputs) && inputs.some(isOneTimeCodeInput);
        const frames = typeof page.frames === 'function' ? page.frames() : [];
        const captchaFrame = frames.some((f) => {
          try { return CAPTCHA_RE.test(f.url()); } catch (e) { return false; }
        });
        const captcha = captchaFrame || (await countOf(CAPTCHA_CONTAINERS)) > 0;
        return { fields, passwordFields, formAction, formActionSameOrigin, oneTimeCode, captcha };
      };

      // PAR-16250 "Privilege check": a fetch run inside the page, so it passes the origin wall and needs
      // no request context or second page. Same-origin only; redirects are not followed. Answers
      // {status, body, truncated} with the body capped at FETCH_BODY_CAP bytes; on failure status 0
      // and `error` is one of cross_origin, timeout, network, redirect. Never throws but for a closed target.
      ctx.fetchFromPage = async (url, opts = {}) => {
        await ensureInitialized();
        const timeoutMs = stepTimeoutMs(opts.timeoutMs) || DEFAULT_FETCH_MS;
        let target;
        try {
          target = new URL(url, page.url());
          if (target.origin !== new URL(page.url()).origin || target.username || target.password) throw new Error('x');
        } catch (e) {
          return { status: 0, body: '', truncated: false, error: 'cross_origin' };
        }
        let timer;
        const backstop = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ status: 0, body: '', truncated: false, error: 'timeout' }), timeoutMs);
        });
        const run = Promise.resolve()
          .then(() => page.evaluate(inPageFetch, { url: target.href, timeoutMs: Math.max(1, timeoutMs - FETCH_MARGIN_MS), cap: FETCH_BODY_CAP }))
          .then((r) => ({
            status: Number.isInteger(r && r.status) ? r.status : 0,
            body: String((r && r.body) || '').slice(0, FETCH_BODY_CAP),
            truncated: !!(r && r.truncated) || String((r && r.body) || '').length > FETCH_BODY_CAP,
            ...(r && r.error ? { error: String(r.error) } : {})
          }), (e) => {
            if (isClosedTargetError(e)) throw e;
            return { status: 0, body: '', truncated: false, error: 'network' };
          });
        run.catch(() => {});
        try {
          return await Promise.race([run, backstop]);
        } finally {
          clearTimeout(timer);
        }
      };

      // Clears every cookie the browser would send to this context's origins (host-only and parent-domain
      // cookies) from the profile. The profile is this identity's alone; nothing else is touched.
      ctx.clearSiteCookies = async () => {
        await ensureInitialized();
        const pattern = cookieDomainPattern(origins);
        if (pattern) await context.clearCookies({ domain: pattern });
      };

      // Empties the network log before a session is handed to an agent (PAR-16250 "Redaction").
      ctx.clearNet = () => { netLog.clear(); };

      return ctx;
    }
  };
}

module.exports = {
  createPlaywrightBrowser, settleMs, actionTimeoutMs, waitReasonOf, isClosedTargetError,
  stepTimeoutMs, isOneTimeCodeInput, inPageFetch, cookieDomainPattern, disablePasswordSavingIn, FETCH_BODY_CAP
};
