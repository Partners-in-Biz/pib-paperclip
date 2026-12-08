'use strict';
// Per-session Xvfb display pool (isolated virtual display per open browser context).
// Each Chromium session gets its own `Xvfb :<n>` so concurrent tasks on different identities
// never overlap on :99 and Live browser streams only the requested session's display.
const childProcess = require('node:child_process');
const fs = require('node:fs');

const DEFAULT_START = 100;
const DEFAULT_MAX = 199;
const DEFAULT_SCREEN = '1440x900x24';
const DEFAULT_READY_TIMEOUT_MS = 3000;
const DEFAULT_POLL_MS = 25;
const DEFAULT_KILL_GRACE_MS = 1500;

function parsePositiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function killChild(child, graceMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    child.once('error', finish);
    try { child.kill('SIGTERM'); } catch (e) { finish(); return; }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) {}
      finish();
    }, graceMs);
    timer.unref?.();
  });
}

function createDisplayPool({
  xvfbPath = '/usr/bin/Xvfb',
  start = DEFAULT_START,
  max = DEFAULT_MAX,
  screen = DEFAULT_SCREEN,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  spawn = childProcess.spawn,
  fs: fsLib = fs,
  logger = () => {}
} = {}) {
  const allocated = new Set();
  const active = new Set();

  function pickNumber() {
    for (let n = start; n <= max; n++) {
      if (allocated.has(n)) continue;
      try {
        if (fsLib.existsSync(`/tmp/.X${n}-lock`) || fsLib.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
      } catch (e) {}
      return n;
    }
    return null;
  }

  function waitForSocket(n, child) {
    const sockPath = `/tmp/.X11-unix/X${n}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const deadline = Date.now() + readyTimeoutMs;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        child.removeListener('exit', onExit);
        child.removeListener('error', onError);
        if (err) reject(err);
        else resolve();
      };
      const onExit = (code, signal) => done(new Error(`Xvfb :${n} exited early (${code ?? signal ?? 'unknown'})`));
      const onError = (err) => done(err);
      child.once('exit', onExit);
      child.once('error', onError);

      const check = () => {
        if (settled) return;
        try {
          if (fsLib.existsSync(sockPath)) { done(null); return; }
        } catch (e) {}
        if (Date.now() >= deadline) {
          done(new Error(`Xvfb :${n} did not become ready in ${readyTimeoutMs}ms`));
          return;
        }
        timer = setTimeout(check, pollMs);
      };
      check();
    });
  }

  async function acquire() {
    const n = pickNumber();
    if (n === null) throw new Error('no_free_display');
    allocated.add(n);
    const display = `:${n}`;
    let child;
    try {
      child = spawn(xvfbPath, [display, '-screen', '0', screen, '-nolisten', 'tcp'], {
        stdio: 'ignore',
        env: { PATH: '/usr/bin:/bin' }
      });
      await waitForSocket(n, child);
    } catch (e) {
      allocated.delete(n);
      await killChild(child, killGraceMs);
      throw e;
    }

    let released = false;
    const entry = {
      display,
      release: async () => {
        if (released) return;
        released = true;
        active.delete(entry);
        try {
          await killChild(child, killGraceMs);
        } finally {
          allocated.delete(n);
        }
      }
    };
    active.add(entry);
    child.once('exit', () => {
      if (!released) {
        released = true;
        active.delete(entry);
        allocated.delete(n);
      }
    });
    return entry;
  }

  async function closeAll() {
    await Promise.all([...active].map((e) => e.release().catch((err) => {
      logger(`pib-browser: display ${e.display} close failed: ${err?.message || 'Error'}`);
    })));
  }

  return {
    acquire,
    closeAll,
    size: () => active.size
  };
}

function createDisplayPoolFromEnv(env = {}, deps = {}) {
  if (env.PIB_BROWSER_PER_SESSION_DISPLAY === '0') return null;
  if (env.PIB_BROWSER_HEADLESS === '1') return null;
  const fsLib = deps.fs || fs;
  const xvfbPath = env.PIB_BROWSER_XVFB || '/usr/bin/Xvfb';
  if (!deps.spawn) {
    try {
      if (!fsLib.existsSync(xvfbPath)) return null;
    } catch (e) {
      return null;
    }
  }
  const start = parsePositiveInt(env.PIB_BROWSER_DISPLAY_START, DEFAULT_START);
  const max = Math.max(start, parsePositiveInt(env.PIB_BROWSER_DISPLAY_MAX, DEFAULT_MAX));
  return createDisplayPool({
    xvfbPath,
    start,
    max,
    screen: env.PIB_BROWSER_SCREEN || DEFAULT_SCREEN,
    ...deps
  });
}

module.exports = { createDisplayPool, createDisplayPoolFromEnv };
