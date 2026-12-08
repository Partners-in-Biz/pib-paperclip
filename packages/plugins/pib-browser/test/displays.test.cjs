'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDisplayPool } = require('../src/displays.cjs');
const { createLiveService, loadLiveConfig, SIGNATURE_HEADER } = require('../src/live.cjs');

function makeFakeSpawn(sockets) {
  const calls = [];
  const spawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killedWith = [];
    child.kill = (sig) => {
      child.killedWith.push(sig);
      child.signalCode = sig;
      const disp = args[0];
      const num = disp.slice(1);
      sockets.delete(`/tmp/.X11-unix/X${num}`);
      process.nextTick(() => child.emit('exit', null, sig));
    };
    calls.push({ bin, args, opts, child });
    const disp = args[0];
    const num = disp.slice(1);
    process.nextTick(() => sockets.add(`/tmp/.X11-unix/X${num}`));
    return child;
  };
  return { spawn, calls };
}

test('createDisplayPool allocates distinct displays, skips locks, and releases cleanly', async () => {
  const sockets = new Set(['/tmp/.X100-lock']);
  const { spawn, calls } = makeFakeSpawn(sockets);
  const pool = createDisplayPool({
    xvfbPath: '/usr/bin/Xvfb',
    start: 100,
    max: 105,
    screen: '1440x900x24',
    pollMs: 5,
    spawn,
    fs: { existsSync: (p) => sockets.has(p) }
  });

  const first = await pool.acquire();
  assert.equal(first.display, ':101');
  assert.deepEqual(calls[0].args, [':101', '-screen', '0', '1440x900x24', '-nolisten', 'tcp']);

  const second = await pool.acquire();
  assert.equal(second.display, ':102');
  assert.equal(pool.size(), 2);

  await first.release();
  assert.equal(pool.size(), 1);
  assert.deepEqual(calls[0].child.killedWith, ['SIGTERM']);

  // Released display number is available again.
  const third = await pool.acquire();
  assert.equal(third.display, ':101');

  await pool.closeAll();
  assert.equal(pool.size(), 0);
});

test('createDisplayPool frees slot when Xvfb exits early', async () => {
  const pool = createDisplayPool({
    start: 110,
    max: 110,
    pollMs: 5,
    spawn: () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => {};
      process.nextTick(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return child;
    },
    fs: { existsSync: () => false }
  });

  await assert.rejects(() => pool.acquire(), /exited early/);
  assert.equal(pool.size(), 0);
});

test('live service routes mode=view&identity=<id> to that identity display and rejects bad identity', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pib-live-disp-'));
  const socketPath = path.join(dir, 'live.sock');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const spawned = [];

  const config = loadLiveConfig({ PIB_BROWSER_LIVE_SOCKET: socketPath, DISPLAY: ':99' });
  const live = createLiveService({
    config,
    apiBase: 'http://fake',
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ algorithm: 'Ed25519', publicKey: pubPem }) }),
    logger: () => {},
    displayFor: (identity, mode) => (mode === 'view' && identity === 'pib:meta' ? ':104' : null),
    spawn: (bin, args, opts) => {
      spawned.push({ bin, args, opts });
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = (sig) => {
        child.signalCode = sig;
        process.nextTick(() => child.emit('exit', null, sig));
      };
      return child;
    }
  });

  await new Promise((resolve) => live.server.listen(socketPath, resolve));
  t.after(async () => {
    await live.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sign = (reqPath) => {
    const payload = Buffer.from(JSON.stringify({
      v: 1,
      socket: socketPath,
      pluginKey: config.pluginKey,
      path: reqPath,
      userId: 'u-1',
      ts: Date.now(),
      nonce: crypto.randomBytes(16).toString('base64url')
    })).toString('base64url');
    const sig = crypto.sign(null, Buffer.from(payload), privateKey).toString('base64url');
    return `${payload}.${sig}`;
  };

  const http = require('node:http');
  const upgrade = (reqPath) => new Promise((resolve) => {
    const req = http.request({
      socketPath,
      path: reqPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
        [SIGNATURE_HEADER]: sign(reqPath)
      }
    });
    req.on('upgrade', (res, sock) => { sock.destroy(); resolve(res.statusCode); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.end();
  });

  // Identity-targeted view uses :104
  assert.equal(await upgrade('/stream?mode=view&identity=pib:meta'), 101);
  assert.equal(spawned[0].args[0], '-display');
  assert.equal(spawned[0].args[1], ':104');
  assert.equal(spawned[0].opts.env.DISPLAY, ':104');

  // Unknown identity falls back to :99
  assert.equal(await upgrade('/stream?mode=view&identity=pib:paperclip'), 101);
  assert.equal(spawned[1].args[1], ':99');
  assert.equal(spawned[1].opts.env.DISPLAY, ':99');

  // Invalid identity is refused with 400
  assert.equal(await upgrade('/stream?mode=view&identity=bad%20id'), 400);
});
