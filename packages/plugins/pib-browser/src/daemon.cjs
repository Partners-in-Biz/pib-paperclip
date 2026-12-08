'use strict';
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const { EXIT } = require('./exit-codes.cjs');
const { createApprovalStore, verifyApproval } = require('./approval.cjs');
const { createHandoff } = require('./handoff.cjs');
const { checkFill } = require('./fill-rules.cjs');
const { authenticate: authFn } = require('./auth.cjs');
const { handoffTimeoutMs } = require('./handoff-session.cjs');
const { createLease } = require('./lease.cjs');
const { createWaitingList } = require('./waiting.cjs');
const { loadAutoLogin, createAutoLoginState, createAuditLog, createLoginStep } = require('./auto-login.cjs');

const MAX_LINE_SIZE = 64 * 1024; // 64 KiB

function loadConfig(env) {
  const socketPath = env.PIB_BROWSER_SOCKET;
  if (!socketPath) throw new Error('socketPath required');
  let socketMode = 0o660;
  if (env.PIB_BROWSER_SOCKET_MODE) {
    const m = env.PIB_BROWSER_SOCKET_MODE;
    // Validate socket mode: accept only octal strings matching /^(0o)?[0-7]{3,4}$/
    if (!/^(0o)?[0-7]{3,4}$/.test(m)) {
      throw new Error('PIB_BROWSER_SOCKET_MODE must be a valid octal string (e.g., 600, 0600, 0o660)');
    }
    socketMode = parseInt((m.startsWith('0o') || m.startsWith('0O') ? m.slice(2) : m), 8);
  }
  const apiBase = (env.PIB_BROWSER_API || env.PAPERCLIP_API_URL || 'http://localhost:3100')
    .replace(/\/+$/, '');
  return {
    socketPath, socketMode,
    apiBase,
    policyPath: env.PIB_BROWSER_POLICY || '',
    sitesPath: env.PIB_BROWSER_SITES || '',
    stateDir: env.PIB_BROWSER_STATE_DIR || '/var/lib/pib-browser',
    handoffDir: env.PIB_BROWSER_HANDOFF_DIR || '/run/pib-browser/handoff',
    handoffTimeoutMs: handoffTimeoutMs(env),
    errorLogPath: env.PIB_BROWSER_ERROR_LOG || '/run/pib-browser/errors.log',
    // Set by systemd for `LoadCredential=` (PAR-16250); unset means no identity has a credential.
    credentialsDir: env.CREDENTIALS_DIRECTORY || null
  };
}
function createServer(deps) {
  const { dispatch, logger } = deps;
  return net.createServer((socket) => {
    let buffer = '';
    let closed = false;
    let requestQueue = Promise.resolve();
    socket.on('data', async (chunk) => {
      if (closed) return;
      buffer += chunk.toString('utf8');
      while (true) {
        // Size cap before delimiter: if buffer is too large and has no newline, reject and close
        if (buffer.length > MAX_LINE_SIZE && !buffer.includes('\n')) {
          socket.write(JSON.stringify({ exit: 2, ok: false, reason: 'bad_request' }) + '\n');
          buffer = '';
          socket.destroy();
          return;
        }
        const idx = buffer.indexOf('\n');
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.length > MAX_LINE_SIZE) {
          socket.write(JSON.stringify({ exit: 2, ok: false, reason: 'bad_request' }) + '\n');
          continue;
        }
        let req;
        try { req = JSON.parse(line); } catch (e) {
          socket.write(JSON.stringify({ exit: 2, ok: false, reason: 'bad_request' }) + '\n');
          continue;
        }
        // Chain request handling per connection with promise queue
        requestQueue = requestQueue.then(() => {
          const start = Date.now();
          const cmd = req.cmd || req.command || 'unknown';
          return Promise.resolve().then(async () => {
            try {
              const result = await dispatch(req);
              socket.write(JSON.stringify(result) + '\n');
              logger({ cmd, exit: result.exit, ms: Date.now() - start });
            } catch (e) {
              console.error(`pib-browser: dispatch threw for cmd=${String(cmd).slice(0, 20)}: ${e?.name || 'Error'}`);
              const result = { exit: EXIT.USAGE, ok: false, reason: 'dispatch_error' };
              socket.write(JSON.stringify(result) + '\n');
              logger({ cmd, exit: result.exit, ms: Date.now() - start });
            }
          });
        }).catch(() => {
          // Catch errors so a throw never breaks the chain
        });
      }
    });
    socket.on('end', () => { closed = true; });
    socket.on('error', () => { closed = true; });
  });
}

function listen(server, socketPath, socketMode) {
  return new Promise((resolve, reject) => {
    const tryListen = () => {
      const prevUmask = process.umask(~socketMode & 0o777);
      try {
        server.listen(socketPath, () => {
          try {
            fs.chmodSync(socketPath, socketMode);
          } catch (err) {
            process.umask(prevUmask);
            server.close(() => {
              try { fs.unlinkSync(socketPath); } catch (e) {}
            });
            return reject(err);
          }
          process.umask(prevUmask);
          resolve();
        });
      } finally {
        process.umask(prevUmask);
      }
      server.once('error', (err) => {
        if (err.code !== 'EADDRINUSE') return reject(err);
        // Check if the socket path is a stale socket or something else
        let isStaleSocket = false;
        try {
          const stat = fs.lstatSync(socketPath);
          if (!stat.isSocket()) {
            // Path exists but is not a socket, reject and do not unlink
            return reject(err);
          }
          isStaleSocket = true;
        } catch (e) {
          // Path doesn't exist, try listening again
          isStaleSocket = false;
        }
        if (isStaleSocket) {
          // Try to connect to verify it's really stale
          const testClient = net.createConnection(socketPath);
          let connected = false;
          testClient.on('connect', () => {
            connected = true;
            testClient.end();
            reject(err);
          });
          testClient.on('error', () => {
            if (!connected) {
              try { fs.unlinkSync(socketPath); } catch (e) {}
              tryListen();
            }
          });
        } else {
          // Socket path doesn't exist, try listening again
          tryListen();
        }
      });
    };
    tryListen();
  });
}
function buildVerifyApproval({ apiBase, store, clock, fetch, dogfoodApprovers = [] }) {
  return (params, { token }) => verifyApproval(params, {
    fetch, apiBase, token, clock, store, dogfoodApprovers
  });
}

function buildDaemon(env = process.env, deps = {}) {
  const config = loadConfig(env);

  const { loadPolicy } = require('./policy.cjs');
  const policyResult = loadPolicy(config.policyPath);
  if (!policyResult.ok) {
    throw new Error('Policy load failed: ' + policyResult.reason);
  }

  let sites = null;
  if (config.sitesPath) {
    try {
      sites = JSON.parse(fs.readFileSync(config.sitesPath, 'utf8'));
    } catch (e) {
      throw new Error('Sites load failed: ' + e.message);
    }
  }

  const store = createApprovalStore({ stateDir: config.stateDir, fs, path });
  // Take-over (PAR-14514 S4): the lease lives in memory only, so a daemon restart ends it.
  const logLine = deps.logger || ((line) => console.log(line));
  const lease = createLease({ logger: logLine });
  const waiting = createWaitingList({ file: path.join(config.stateDir, 'waiting.json'), fs, logger: logLine });
  const handoff = createHandoff({ dir: config.handoffDir, fs, lease });

  // Automatic login (PAR-16250): only identities with a valid `autoLogin` entry in sites.json. With no such
  // key there is no login step and `open` behaves as before.
  const autoLoginEntries = loadAutoLogin({ sites, policy: policyResult.policy, logger: logLine });
  const autoLogin = autoLoginEntries.size === 0 ? null : createLoginStep({
    entries: autoLoginEntries,
    state: createAutoLoginState({ file: path.join(config.stateDir, 'autologin.json'), fs, logger: logLine }),
    audit: createAuditLog({ path: path.join(config.stateDir, 'autologin-audit.log'), fs, journal: logLine }),
    credentialsDir: config.credentialsDir,
    fs,
    logger: logLine
  });

  const dispatchClock = { now: () => Date.now() };
  const verifyApprovalFn = buildVerifyApproval({
    apiBase: config.apiBase,
    store,
    clock: dispatchClock,
    fetch: deps.fetch || globalThis.fetch,
    dogfoodApprovers: policyResult.policy.dogfoodApprovers || []
  });

  // Set up browser env: use provided env or default headless to '0' (headed)
  const browserEnv = {
    ...env,
    PIB_BROWSER_HEADLESS: env.PIB_BROWSER_HEADLESS ?? '0'
  };

  const { createDisplayPoolFromEnv } = require('./displays.cjs');
  const displayPool = deps.displayPool !== undefined ? deps.displayPool : createDisplayPoolFromEnv(browserEnv, { logger: logLine });

  const { createPlaywrightBrowser } = require('./driver-playwright.cjs');
  const browser = createPlaywrightBrowser({
    env: browserEnv,
    playwright: deps.playwright,
    displayPool
  });

  const { createDispatcher } = require('./dispatch.cjs');
  const { dispatch, sessions, handoffs, release, canStart } = createDispatcher({
    authenticate: (req) => authFn(req, { fetch: deps.fetch || globalThis.fetch, apiBase: config.apiBase }),
    apiBase: config.apiBase,
    browser,
    policy: policyResult.policy,
    sites,
    clock: () => new Date(),
    verifyApproval: verifyApprovalFn,
    handoff,
    handoffTimeoutMs: config.handoffTimeoutMs,
    checkFill,
    errorLogPath: config.errorLogPath,
    lease,
    waiting,
    autoLogin
  });

  // Identities with an agent session open, for the live service's /status. Keys are `agentId|identity`.
  const agentIdentities = () => [...new Set([...sessions.keys()].map((k) => k.slice(k.indexOf('|') + 1)))].sort();

  // Same sessions with who and what: `[{ agentId, identity, companyId, issue, lastActiveAt }]`, for /status `sessions`.
  const agentSessionsDetail = () => [...sessions].map(([k, s]) => ({ agentId: k.slice(0, k.indexOf('|')), identity: k.slice(k.indexOf('|') + 1), companyId: s.companyId || null, issue: s.issue || null, lastActiveAt: s.lastActiveAt || null }));

  const takeover = { lease, waiting, open: (identity) => handoffs.start(identity), release, canStart };

  // Resolve the Xvfb display for a live stream (per-session display when active, else fallback in live.cjs).
  const displayFor = (identity, mode) => {
    if (mode === 'control') {
      return identity ? (handoffs.displayOf(identity) || null) : null;
    }
    if (identity) {
      for (const [k, s] of sessions) {
        if (k.endsWith(`|${identity}`)) {
          const d = s.ctx?.display?.();
          if (d) return d;
        }
      }
      return handoffs.displayOf(identity) || null;
    }
    let best = null;
    for (const s of sessions.values()) {
      const d = s.ctx?.display?.();
      if (!d) continue;
      if (!best || (s.lastActiveAt || 0) > best.at) best = { display: d, at: s.lastActiveAt || 0 };
    }
    return best?.display || null;
  };

  // GET /status `autoLogin` rows; null (field left out) with no `autoLogin` key.
  const autoLoginStatus = () => (autoLogin ? autoLogin.status() : null);

  return { config, dispatch, browser, displayPool, displayFor, policyResult, agentIdentities, agentSessionsDetail, takeover, autoLoginStatus };
}

// The live service (PAR-14514 S2) on its own socket. It never takes the agent
// socket down with it: a failure here (even a missing `ws` package) leaves it off.
async function startLive({ env, apiBase, agentIdentities, agentSessionsDetail, fetch, takeover, autoLoginStatus, displayFor }) {
  try {
    const { loadLiveConfig, createLiveService } = require('./live.cjs');
    const config = loadLiveConfig(env);
    const live = createLiveService({ config, apiBase, agentIdentities, agentSessionsDetail, fetch, takeover, autoLoginStatus, displayFor });
    await listen(live.server, config.socketPath, config.socketMode);
    console.log(`Live service listening on ${config.socketPath}`);
    return live;
  } catch (err) {
    console.error(`pib-browser: live service off: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

// Ends every live stream, x11vnc and per-session Xvfb before the process goes, then dies of the signal as before.
function closeLiveOnSignal(live, displayPool) {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      const bound = new Promise((resolve) => setTimeout(resolve, 3000).unref());
      const shutdown = Promise.all([
        live ? live.close().catch(() => {}) : Promise.resolve(),
        displayPool ? displayPool.closeAll().catch(() => {}) : Promise.resolve()
      ]);
      Promise.race([shutdown, bound]).catch(() => {}).finally(() => process.kill(process.pid, signal));
    });
  }
}

async function main() {
  try {
    const { config, dispatch, displayPool, displayFor, agentIdentities, agentSessionsDetail, takeover, autoLoginStatus } = buildDaemon(process.env);
    // A stray rejection from the browser driver must not take every open session
    // down with the process (PAR-9187). Record it where agents can read it.
    const { createErrorLog } = require('./errlog.cjs');
    const crashLog = createErrorLog({ path: config.errorLogPath });
    process.on('unhandledRejection', (reason) => {
      crashLog.record({ phase: 'unhandledRejection', error: reason });
      console.error(`pib-browser: unhandled rejection: ${reason?.name || 'Error'}`);
    });
    const server = createServer({ dispatch, logger: () => {} });

    try {
      await listen(server, config.socketPath, config.socketMode);
      console.log(`Daemon listening on ${config.socketPath}`);
    } catch (err) {
      console.error('Failed to start daemon:', err.message);
      process.exit(1);
    }
    const live = await startLive({ env: process.env, apiBase: config.apiBase, agentIdentities, agentSessionsDetail, takeover, autoLoginStatus, displayFor });
    if (live || displayPool) closeLiveOnSignal(live, displayPool);
  } catch (err) {
    console.error('Daemon error:', err.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Daemon error:', err.message);
    process.exit(1);
  });
}

module.exports = { loadConfig, createServer, listen, buildVerifyApproval, buildDaemon, startLive };
