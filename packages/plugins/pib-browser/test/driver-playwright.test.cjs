'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createPlaywrightBrowser } = require('../src/driver-playwright.cjs');

test('driver-playwright', async (t) => {
  await t.test('requiring module does not launch browser', () => {
    assert.ok(typeof createPlaywrightBrowser === 'function');
  });

  await t.test('launch failure throws error with code NO_BROWSER', async () => {
    const fakePw = {
      chromium: {
        launchPersistentContext: async () => {
          throw new Error('Failed to launch');
        }
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });

    let errorCode = null;
    try {
      const ctx = browser.newContext({ origins: ['https://example.com'], guard: () => true });
      await ctx.goto('https://example.com');
    } catch (e) {
      errorCode = e.code;
    }

    assert.equal(errorCode, 'NO_BROWSER');
  });

  await t.test('ctx has exactly the expected interface keys', async () => {
    const fakePage = {
      url: () => 'https://example.com',
      goto: async () => {},
      locator: () => ({
        click: async () => {},
        fill: async () => {},
        innerText: async () => '',
        getAttribute: async () => null,
        first: () => ({ getAttribute: async () => null }),
        filter: () => ({ click: async () => {} })
      }),
      on: () => {},
      screenshot: async () => {},
      mainFrame: () => ({})
    };

    const fakeContext = {
      pages: () => [fakePage],
      route: async () => {},
      on: () => {},
      close: async () => {}
    };

    const fakePw = {
      chromium: {
        launchPersistentContext: async () => fakeContext
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const ctx = browser.newContext({ origins: ['https://example.com'], guard: () => true });

    const keys = Object.keys(ctx).sort();
    const expected = [
      'click', 'close', 'describe', 'drag', 'fill', 'goto', 'hasText', 'label', 'net', 'select', 'setViewport', 'shot', 'text', 'upload', 'url', 'violations'
    ].sort();

    assert.deepEqual(keys, expected);
  });

  await t.test('disallowed request is aborted and recorded in violations', async () => {
    let routeHandler = null;

    const fakePage = {
      url: () => 'https://example.com',
      goto: async () => {},
      locator: () => ({
        click: async () => {},
        fill: async () => {},
        innerText: async () => 'loaded',
        getAttribute: async () => null,
        first: () => ({ getAttribute: async () => null }),
        filter: () => ({ click: async () => {} })
      }),
      on: () => {},
      screenshot: async () => {},
      mainFrame: () => ({})
    };

    const fakeContext = {
      pages: () => [fakePage],
      route: async (pattern, handler) => {
        routeHandler = handler;
      },
      on: () => {},
      close: async () => {}
    };

    const fakePw = {
      chromium: {
        launchPersistentContext: async () => fakeContext
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const guard = (url) => !url.includes('disallowed');
    const ctx = browser.newContext({ origins: ['https://example.com'], guard });

    await ctx.goto('https://example.com');

    const aborted = [];
    const mockRoute = {
      request: () => ({ url: () => 'https://disallowed.com/path' }),
      abort: () => aborted.push(true),
      continue: () => {}
    };

    await routeHandler(mockRoute);

    const violations = ctx.violations();
    assert.ok(violations.length > 0);
    assert.equal(violations[0].url, 'https://disallowed.com/path');
    assert.ok(aborted.length > 0);
  });

  await t.test('allowed request is continued', async () => {
    let routeHandler = null;

    const fakePage = {
      url: () => 'https://example.com',
      goto: async () => {},
      locator: () => ({
        click: async () => {},
        fill: async () => {},
        innerText: async () => 'loaded',
        getAttribute: async () => null,
        first: () => ({ getAttribute: async () => null }),
        filter: () => ({ click: async () => {} })
      }),
      on: () => {},
      screenshot: async () => {},
      mainFrame: () => ({})
    };

    const fakeContext = {
      pages: () => [fakePage],
      route: async (pattern, handler) => {
        routeHandler = handler;
      },
      on: () => {},
      close: async () => {}
    };

    const fakePw = {
      chromium: {
        launchPersistentContext: async () => fakeContext
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const guard = () => true;
    const ctx = browser.newContext({ origins: ['https://example.com'], guard });

    await ctx.goto('https://example.com');

    const continued = [];
    const mockRoute = {
      request: () => ({ url: () => 'https://example.com/resource' }),
      abort: () => {},
      continue: () => continued.push(true)
    };

    await routeHandler(mockRoute);

    assert.ok(continued.length > 0);
    assert.equal(ctx.violations().length, 0);
  });

  await t.test('popup to disallowed origin is closed and recorded', async () => {
    let pageHandler = null;

    const fakePage = {
      url: () => 'https://example.com',
      goto: async () => {},
      locator: () => ({
        click: async () => {},
        fill: async () => {},
        innerText: async () => 'loaded',
        getAttribute: async () => null,
        first: () => ({ getAttribute: async () => null }),
        filter: () => ({ click: async () => {} })
      }),
      on: () => {},
      screenshot: async () => {},
      mainFrame: () => ({})
    };

    const fakeContext = {
      pages: () => [fakePage],
      route: async () => {},
      on: (event, handler) => {
        if (event === 'page') pageHandler = handler;
      },
      close: async () => {}
    };

    const fakePw = {
      chromium: {
        launchPersistentContext: async () => fakeContext
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const guard = (url) => url.includes('example.com');
    const ctx = browser.newContext({ origins: ['https://example.com'], guard });

    await ctx.goto('https://example.com');

    const closed = [];
    const popup = {
      url: () => 'https://evil.com',
      close: () => closed.push(true)
    };

    await pageHandler(popup);

    const violations = ctx.violations();
    assert.ok(violations.some(v => v.kind === 'popup'));
    assert.ok(closed.length > 0);
  });

  await t.test('query string and fragment stripped from violations', async () => {
    let routeHandler = null;

    const fakePage = {
      url: () => 'https://example.com',
      goto: async () => {},
      locator: () => ({
        click: async () => {},
        fill: async () => {},
        innerText: async () => 'loaded',
        getAttribute: async () => null,
        first: () => ({ getAttribute: async () => null }),
        filter: () => ({ click: async () => {} })
      }),
      on: () => {},
      screenshot: async () => {},
      mainFrame: () => ({})
    };

    const fakeContext = {
      pages: () => [fakePage],
      route: async (pattern, handler) => {
        routeHandler = handler;
      },
      on: () => {},
      close: async () => {}
    };

    const fakePw = {
      chromium: {
        launchPersistentContext: async () => fakeContext
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const ctx = browser.newContext({ origins: [], guard: () => false });

    await ctx.goto('https://example.com');

    const mockRoute = {
      request: () => ({ url: () => 'https://example.com/page?token=secret&user=bob#section' }),
      abort: () => {},
      continue: () => {}
    };

    await routeHandler(mockRoute);

    const violations = ctx.violations();
    assert.equal(violations[0].url, 'https://example.com/page');
    assert.ok(!violations[0].url.includes('token'));
    assert.ok(!violations[0].url.includes('section'));
  });

  await t.test('shot passes region as clip parameter', async () => {
    const captureOpts = {};
    const fakePage = {
      url: () => 'https://example.com',
      goto: async () => {},
      locator: () => ({
        click: async () => {},
        fill: async () => {},
        innerText: async () => 'loaded',
        getAttribute: async () => null,
        first: () => ({ getAttribute: async () => null }),
        filter: () => ({ click: async () => {} })
      }),
      on: () => {},
      screenshot: async (opts) => {
        Object.assign(captureOpts, opts);
      },
      mainFrame: () => ({})
    };

    const fakeContext = {
      pages: () => [fakePage],
      route: async () => {},
      on: () => {},
      close: async () => {}
    };

    const fakePw = {
      chromium: {
        launchPersistentContext: async () => fakeContext
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const ctx = browser.newContext({ origins: ['https://example.com'], guard: () => true });

    await ctx.shot('/tmp/test.png', { region: { x: 10, y: 20, w: 100, h: 50 } });

    assert.equal(captureOpts.clip.x, 10);
    assert.equal(captureOpts.clip.y, 20);
    assert.equal(captureOpts.clip.width, 100);
    assert.equal(captureOpts.clip.height, 50);
    assert.equal(captureOpts.fullPage, false);
    assert.equal(captureOpts.maskColor, '#000000');
  });

  await t.test('shot passes redactSelectors as mask locators', async () => {
    const captureOpts = {};
    const locators = [];

    const fakePage = {
      url: () => 'https://example.com',
      goto: async () => {},
      locator: (sel) => {
        const locator = {
          click: async () => {},
          fill: async () => {},
          innerText: async () => 'loaded',
          getAttribute: async () => null,
          first: () => ({ getAttribute: async () => null }),
          filter: () => ({ click: async () => {} })
        };
        if (sel.includes('password') || sel.includes('token')) {
          locators.push(sel);
        }
        return locator;
      },
      on: () => {},
      screenshot: async (opts) => {
        Object.assign(captureOpts, opts);
      },
      mainFrame: () => ({})
    };

    const fakeContext = {
      pages: () => [fakePage],
      route: async () => {},
      on: () => {},
      close: async () => {}
    };

    const fakePw = {
      chromium: {
        launchPersistentContext: async () => fakeContext
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const ctx = browser.newContext({ origins: ['https://example.com'], guard: () => true });

    await ctx.shot('/tmp/test.png', { redactSelectors: ['[type=password]', '[data-sensitive]'] });

    assert.ok(captureOpts.mask);
    assert.ok(Array.isArray(captureOpts.mask));
    assert.ok(captureOpts.mask.length > 0);
  });

  await t.test('launch options include serviceWorkers:block and acceptDownloads:false', async () => {
    const launchOpts = {};

    const fakePw = {
      chromium: {
        launchPersistentContext: async (profilePath, opts) => {
          Object.assign(launchOpts, opts);
          return {
            pages: () => [],
            newPage: async () => ({
              url: () => 'https://example.com',
              goto: async () => {},
              locator: () => ({
                click: async () => {},
                fill: async () => {},
                innerText: async () => 'loaded',
                getAttribute: async () => null,
                first: () => ({ getAttribute: async () => null }),
                filter: () => ({ click: async () => {} })
              }),
              on: () => {},
              screenshot: async () => {},
              mainFrame: () => ({})
            }),
            route: async () => {},
            on: () => {},
            close: async () => {}
          };
        }
      }
    };

    const browser = createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp' });
    const ctx = browser.newContext({ origins: ['https://example.com'], guard: () => true });

    await ctx.goto('https://example.com');

    assert.equal(launchOpts.serviceWorkers, 'block');
    assert.equal(launchOpts.acceptDownloads, false);
  });
});

test('driver-playwright on a live page (2026-11-12)', async (t) => {
  const { settleMs, isClosedTargetError } = require('../src/driver-playwright.cjs');
  const make = (page, env = {}) => {
    const fakeContext = { pages: () => [page], route: async () => {}, on: () => {}, close: async () => {} };
    const fakePw = { chromium: { launchPersistentContext: async () => fakeContext } };
    return createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp', env })
      .newContext({ origins: ['https://example.com'], guard: () => true });
  };
  const basePage = (over) => Object.assign({
    url: () => 'https://example.com',
    on: () => {}, screenshot: async () => {}, mainFrame: () => ({}),
    locator: () => ({ innerText: async () => '' })
  }, over);
  const closed = () => { const e = new Error('Target page, context or browser has been closed'); e.name = 'TargetClosedError'; return e; };

  await t.test('settleMs: empty and bad values give the default, 0 stays 0, the most is 30 s', () => {
    assert.equal(settleMs({}), 8000);
    for (const [raw, want] of [['', 8000], ['  ', 8000], ['0', 0], [0, 0], ['-1', 8000], ['abc', 8000], ['99999', 30000], ['2500', 2500], [undefined, 8000], [null, 8000]]) {
      assert.equal(settleMs({ PIB_BROWSER_SETTLE_MS: raw }), want, JSON.stringify(raw));
    }
  });

  await t.test('goto loads the document and does not fail when the network never goes idle', async () => {
    const calls = [];
    const ctx = make(basePage({
      goto: async (url, opts) => { calls.push(['goto', opts.waitUntil]); },
      waitForLoadState: async (state, opts) => { calls.push(['settle', state, opts.timeout]); throw new Error('Timeout 8000ms exceeded.'); }
    }));
    await ctx.goto('https://example.com');
    assert.deepEqual(calls, [['goto', 'domcontentloaded'], ['settle', 'networkidle', 8000]]);
  });

  await t.test('goto never passes timeout 0 to the settle wait (Playwright reads 0 as no timeout)', async () => {
    for (const raw of ['0', '']) {
      const calls = [];
      const ctx = make(basePage({
        goto: async () => { calls.push('goto'); },
        waitForLoadState: async (state, opts) => { calls.push(opts.timeout); }
      }), { PIB_BROWSER_SETTLE_MS: raw });
      await ctx.goto('https://example.com');
      assert.deepEqual(calls, raw === '0' ? ['goto'] : ['goto', 8000], JSON.stringify(raw));
    }
  });

  await t.test('goto lets a closed target through from the settle wait', async () => {
    const ctx = make(basePage({ goto: async () => {}, waitForLoadState: async () => { throw closed(); } }));
    await assert.rejects(() => ctx.goto('https://example.com'), (e) => isClosedTargetError(e));
  });

  await t.test('goto still reports a document that fails to load', async () => {
    const ctx = make(basePage({ goto: async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); } }));
    await assert.rejects(() => ctx.goto('https://example.com'), /ERR_CONNECTION_REFUSED/);
  });

  await t.test('hasText reads once by default and waits when asked', async () => {
    let reads = 0;
    const ctx = make(basePage({
      goto: async () => {},
      locator: () => ({ innerText: async () => { reads += 1; return reads >= 3 ? 'Dashboard New task' : 'Loading'; } })
    }));
    await ctx.goto('https://example.com');
    assert.equal(await ctx.hasText('New task'), false);
    assert.equal(reads, 1);
    assert.equal(await ctx.hasText('New task', { timeoutMs: 3000 }), true);
    assert.equal(reads, 3);
  });

  await t.test('hasText with no option throws what the read throws, as before', async () => {
    const ctx = make(basePage({ goto: async () => {}, locator: () => ({ innerText: async () => { throw new Error('element detached'); } }) }));
    await ctx.goto('https://example.com');
    await assert.rejects(() => ctx.hasText('New task'), /element detached/);
  });

  await t.test('hasText lets a closed target through, with and without a wait', async () => {
    const ctx = make(basePage({ goto: async () => {}, locator: () => ({ innerText: async () => { throw closed(); } }) }));
    await ctx.goto('https://example.com');
    await assert.rejects(() => ctx.hasText('New task'), (e) => isClosedTargetError(e));
    await assert.rejects(() => ctx.hasText('New task', { timeoutMs: 2000 }), (e) => isClosedTargetError(e));
  });

  await t.test('hasText inside a wait tries a failed read again, bounds each read, and gives up on time', async () => {
    const timeouts = [];
    const ctx = make(basePage({ goto: async () => {}, locator: () => ({ innerText: async (o) => { timeouts.push(o && o.timeout); throw new Error('element detached'); } }) }));
    await ctx.goto('https://example.com');
    const t0 = Date.now();
    assert.equal(await ctx.hasText('New task', { timeoutMs: 600 }), false);
    const took = Date.now() - t0;
    assert.ok(took >= 500 && took < 3000, String(took));
    assert.ok(timeouts.length >= 2);
    assert.ok(timeouts.every((x) => x >= 1 && x <= 600), JSON.stringify(timeouts));
  });
});

test('driver-playwright click/fill timeouts (PAR-14819)', async (t) => {
  const { actionTimeoutMs, waitReasonOf } = require('../src/driver-playwright.cjs');
  const make = (page, env = {}) => {
    const fakeContext = { pages: () => [page], route: async () => {}, on: () => {}, close: async () => {} };
    const fakePw = { chromium: { launchPersistentContext: async () => fakeContext } };
    return createPlaywrightBrowser({ playwright: fakePw, profileRoot: '/tmp', env })
      .newContext({ origins: ['https://example.com'], guard: () => true });
  };
  // Real Playwright 1.62 call-log shapes (captured from Chromium 1248).
  const logErr = (...lines) => {
    const e = new Error('locator.click: Timeout 15000ms exceeded.\nCall log:\n' + lines.map((l) => '  - ' + l).join('\n'));
    e.name = 'TimeoutError';
    return e;
  };
  const head = ["waiting for locator('#x')", 'locator resolved to <button id="x">Send</button>', 'attempting click action', 'waiting for element to be visible, enabled and stable'];
  const unstableErr = () => logErr(...head, 'element is not stable', 'retrying click action', 'waiting 500ms');
  const coveredErr = () => logErr(...head, 'element is visible, enabled and stable', 'scrolling into view if needed', 'done scrolling', '<div id="c" class="x"></div> intercepts pointer events', 'retrying click action', 'waiting 500ms');
  const timeoutErr = unstableErr;

  await t.test('actionTimeoutMs: default 15 s, bad values default, 0 never means no timeout, most is 60 s', () => {
    for (const [raw, want] of [[undefined, 15000], ['', 15000], ['0', 15000], ['-5', 15000], ['abc', 15000], ['2500', 2500], ['999999', 60000]]) {
      assert.equal(actionTimeoutMs({ PIB_BROWSER_ACTION_TIMEOUT_MS: raw }), want, JSON.stringify(raw));
    }
  });

  await t.test('waitReasonOf returns the last wait line from the call log', () => {
    assert.equal(waitReasonOf(unstableErr()), 'element is not stable');
    assert.equal(waitReasonOf(coveredErr()), '<div> intercepts pointer events');
    assert.equal(waitReasonOf(new Error('Timeout 5ms exceeded.')), '');
  });

  await t.test('click passes the bounded timeout and no force by default; force only when asked', async () => {
    const seen = [];
    const ctx = make({ url: () => 'https://example.com', on: () => {}, mainFrame: () => ({}),
      locator: () => ({ click: async (o) => { seen.push(o); }, fill: async (v, o) => { seen.push(o); } }) },
      { PIB_BROWSER_ACTION_TIMEOUT_MS: '4000' });
    await ctx.click('#x');
    await ctx.click('#x', undefined, { force: true });
    await ctx.fill('#x', 'v', { force: true });
    assert.deepEqual(seen, [{ timeout: 4000 }, { timeout: 4000, force: true }, { timeout: 4000, force: true }]);
  });

  await t.test('a click timeout keeps the Playwright wait reason on the error', async () => {
    const ctx = make({ url: () => 'https://example.com', on: () => {}, mainFrame: () => ({}),
      locator: () => ({ click: async () => { throw timeoutErr(); } }) });
    await assert.rejects(() => ctx.click('#x'), (e) => e.waitReason === 'element is not stable');
  });
});

test('real Chromium through the dispatcher: timeout names the cause, session survives (PAR-14819)', async (t) => {
  const fs = require('node:fs');
  const exe = process.env.PIB_BROWSER_CHROMIUM || '/opt/pib-browser/ms-playwright/chromium-1248/chrome-linux64/chrome';
  if (!fs.existsSync(exe)) return t.skip('no Chromium');
  const http = require('node:http');
  const os = require('node:os');
  const path = require('node:path');
  const { createDispatcher } = require('../src/dispatch.cjs');
  const { createApprovalStore, verifyApproval } = require('../src/approval.cjs');
  const { EXIT } = require('../src/exit-codes.cjs');
  const html = '<style>#m{position:absolute;left:0;top:50px;animation:mv .3s infinite alternate}@keyframes mv{to{left:300px}}#d{position:absolute;top:120px}</style><h1>Home</h1><button id=m>M</button><button id=d onclick="document.title=\'gone\'">Delete</button>';
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(html); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pbr-'));
  const store = createApprovalStore({ stateDir: tmp });
  const now = Date.now();
  const marker = 'approval for client:ca:site:#d';
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith('/comments') ? [] : url.endsWith('/activity') ? [{ id: 'a', action: 'issue.updated', createdAt: new Date(now - 1000).toISOString(), actorType: 'user', actorId: 'u', details: { changes: { status: { from: 'open', to: 'done' } } } }] : { id: 'PAR-9', status: 'done', companyId: 'ca', description: marker, completedAt: new Date(now - 1000).toISOString() }) });
  const browser = createPlaywrightBrowser({ profileRoot: tmp, env: { PIB_BROWSER_CHROMIUM: exe, PIB_BROWSER_HEADLESS: '1', PIB_BROWSER_ACTION_TIMEOUT_MS: '2000' } });
  const { dispatch } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1234', companyId: 'ca' } }),
    browser,
    policy: { version: 1, agents: { a1: { identities: ['client:ca:site'] } }, identities: { 'client:ca:site': { origins: [origin] } } },
    sites: { sites: { site: { label: 'S', origins: [origin], loggedIn: { url: origin + '/', expect: 'Home' }, confirm: [], redact: [], destructive: { selectors: ['#d'], text: [] } } } },
    clock: () => new Date(),
    checkFill: () => ({ ok: true }),
    verifyApproval: (a, o) => verifyApproval(a, { ...o, fetch, apiBase: 'http://api', clock: { now: () => now }, store })
  });
  const base = { token: 'valid', issue: 'PAR-1234', identity: 'client:ca:site' };
  try {
    const o = await dispatch({ ...base, cmd: 'open' });
    assert.equal(o.ok, true, JSON.stringify(o));
    const c = await dispatch({ ...base, cmd: 'click', args: { selector: '#m' } });
    assert.equal(c.reason, 'timeout: element is not stable');
    const tx = await dispatch({ ...base, cmd: 'text', args: { selector: 'h1' } });
    assert.equal(tx.ok, true, JSON.stringify(tx));
    // Destructive click + --force + ONE approval: one click, approval burnt once, second use refused.
    const f = await dispatch({ ...base, cmd: 'click', args: { selector: '#d', approval: 'PAR-9', force: true } });
    assert.equal(f.exit, EXIT.DONE, JSON.stringify(f));
    const f2 = await dispatch({ ...base, cmd: 'click', args: { selector: '#d', approval: 'PAR-9', force: true } });
    assert.equal(f2.reason, 'approval_already_used');
  } finally {
    await dispatch({ ...base, cmd: 'close' }).catch(() => {});
    srv.close();
  }
});

test('driver-playwright automatic-login methods (PAR-16267)', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const http = require('node:http');
  const { inPageFetch, FETCH_BODY_CAP, cookieDomainPattern, isOneTimeCodeInput, stepTimeoutMs } = require('../src/driver-playwright.cjs');
  const closed = () => { const e = new Error('Target page, context or browser has been closed'); e.name = 'TargetClosedError'; return e; };
  const make = (page, { env = {}, contextOver = {}, opts = {}, origins = ['https://example.com'], profileRoot = '/tmp', launched = [] } = {}) => {
    const fakeContext = Object.assign({ pages: () => [page], route: async () => {}, on: () => {}, close: async () => {} }, contextOver);
    const fakePw = { chromium: { launchPersistentContext: async (p, o) => { launched.push({ p, o }); return fakeContext; } } };
    return createPlaywrightBrowser({ playwright: fakePw, profileRoot, env })
      .newContext({ origins, guard: () => true, identity: 'pib:qa', loginTools: true, ...opts });
  };
  // A fake page: `dom` maps a selector to its elements ({type, action}); `inputs` is every <input>; `frames` are frame URLs.
  const fakePage = ({ url = 'https://example.com/auth', body = '', dom = {}, inputs = [], frames = [], over = {} } = {}) => {
    const state = { url, body, dom, inputs, frames, calls: [] };
    const page = Object.assign({
      url: () => state.url, on: () => {}, mainFrame: () => ({}), screenshot: async () => {},
      goto: async () => {},
      frames: () => state.frames.map((u) => ({ url: () => u })),
      locator: (sel) => {
        const els = () => (sel === 'input' ? state.inputs : state.dom[sel] || []);
        return {
          count: async () => { state.calls.push(['count', sel]); return els().length; },
          innerText: async (o) => { state.calls.push(['innerText', o && o.timeout]); return typeof state.body === 'function' ? state.body() : state.body; },
          first: () => ({
            getAttribute: async (name, o) => {
              state.calls.push(['getAttribute', sel, o && o.timeout]);
              if (!els().length) throw new Error('Timeout 30000ms exceeded.');
              return els()[0][name] ?? null;
            },
            evaluate: async (fn, arg, o) => {
              state.calls.push(['evaluate', sel, o && o.timeout]);
              const el = els()[0];
              return fn({ form: el.action === undefined ? null : { action: el.action } });
            }
          }),
          evaluateAll: async (fn) => fn(els().map((i) => ({ getAttribute: (k) => i[k] ?? null, id: i.id || '' }))),
          click: async (o) => { state.calls.push(['click', o]); },
          fill: async (v, o) => { state.calls.push(['fill', o]); }
        };
      }
    }, over);
    return { page, state };
  };
  const loginDom = {
    'input[name=email]': [{ type: 'email' }],
    'input[name=password]': [{ type: 'password', action: 'https://example.com/api/auth/sign-in/email' }],
    'input[type=password]': [{ type: 'password' }],
    'button[type=submit]': [{ type: 'submit' }]
  };
  const sel = { user: 'input[name=email]', password: 'input[name=password]', submit: 'button[type=submit]' };

  await t.test('without loginTools the context keys are as before', () => {
    const { page } = fakePage();
    const ctx = make(page, { opts: { loginTools: false } });
    assert.ok(!('fetchFromPage' in ctx) && !('waitLoginOrLoggedIn' in ctx) && !('clearSiteCookies' in ctx));
  });

  await t.test('stepTimeoutMs: unset, 0, negative and junk mean not given; the most is 60 s', () => {
    for (const [raw, want] of [[undefined, null], [null, null], ['', null], [0, null], [-5, null], ['abc', null], [2500, 2500], [2500.7, 2500], [999999, 60000]]) {
      assert.equal(stepTimeoutMs(raw), want, JSON.stringify(raw));
    }
  });

  await t.test('goto passes timeoutMs to Playwright and caps the settle wait at the time left', async () => {
    const calls = [];
    const { page } = fakePage({ over: {
      goto: async (url, o) => { calls.push(['goto', o]); await new Promise((r) => setTimeout(r, 120)); },
      waitForLoadState: async (s, o) => { calls.push(['settle', o.timeout]); }
    } });
    const ctx = make(page);
    await ctx.goto('https://example.com/auth', { timeoutMs: 1000 });
    assert.deepEqual(calls[0], ['goto', { waitUntil: 'domcontentloaded', timeout: 1000 }]);
    assert.ok(calls[1][1] > 0 && calls[1][1] <= 900, JSON.stringify(calls));
    calls.length = 0;
    await ctx.goto('https://example.com/auth');
    assert.deepEqual(calls, [['goto', { waitUntil: 'domcontentloaded' }], ['settle', 8000]]);
  });

  await t.test('goto skips the settle wait when no time is left', async () => {
    const calls = [];
    const { page } = fakePage({ over: {
      goto: async () => { calls.push('goto'); await new Promise((r) => setTimeout(r, 60)); },
      waitForLoadState: async () => { calls.push('settle'); }
    } });
    await make(page).goto('https://example.com/auth', { timeoutMs: 20 });
    assert.deepEqual(calls, ['goto']);
  });

  await t.test('fill and click pass timeoutMs as the action timeout; without it the old default stays', async () => {
    const { page, state } = fakePage();
    const ctx = make(page, { env: { PIB_BROWSER_ACTION_TIMEOUT_MS: '4000' } });
    await ctx.fill('#u', 'x', { timeoutMs: 1500 });
    await ctx.click('#s', undefined, { timeoutMs: 900 });
    await ctx.fill('#u', 'x');
    await ctx.click('#s');
    await ctx.click('#s', undefined, { timeoutMs: 0 });
    assert.deepEqual(state.calls.filter((c) => c[0] === 'fill' || c[0] === 'click'),
      [['fill', { timeout: 1500 }], ['click', { timeout: 900 }], ['fill', { timeout: 4000 }], ['click', { timeout: 4000 }], ['click', { timeout: 4000 }]]);
  });

  await t.test('waitLoginOrLoggedIn answers logged_out early on loginUrl with the password field', async () => {
    const { page, state } = fakePage({ url: 'https://example.com/auth?next=%2Finbox', dom: loginDom });
    const ctx = make(page);
    const t0 = Date.now();
    const r = await ctx.waitLoginOrLoggedIn({ expect: 'Inbox', loginUrl: 'https://example.com/auth', passwordSelector: 'input[name=password]', timeoutMs: 5000 });
    assert.deepEqual(r, { state: 'logged_out' });
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(state.calls.some((c) => c[0] === 'innerText' && c[1] >= 1 && c[1] <= 5000));
  });

  await t.test('waitLoginOrLoggedIn waits for the text and answers logged_in', async () => {
    let reads = 0;
    const { page } = fakePage({ url: 'https://example.com/inbox', body: () => (++reads >= 3 ? 'Inbox New task' : 'Loading'), dom: loginDom });
    const r = await make(page).waitLoginOrLoggedIn({ expect: 'Inbox', loginUrl: 'https://example.com/auth', passwordSelector: 'input[name=password]', timeoutMs: 3000 });
    assert.deepEqual(r, { state: 'logged_in' });
    assert.equal(reads, 3);
  });

  await t.test('waitLoginOrLoggedIn: on loginUrl without the field, or on another path, waits to the timeout', async () => {
    for (const [url, dom] of [['https://example.com/auth', {}], ['https://example.com/other', loginDom], ['https://evil.example/auth', loginDom]]) {
      const { page } = fakePage({ url, dom });
      const t0 = Date.now();
      const r = await make(page).waitLoginOrLoggedIn({ expect: 'Inbox', loginUrl: 'https://example.com/auth', passwordSelector: 'input[name=password]', timeoutMs: 400 });
      const took = Date.now() - t0;
      assert.deepEqual(r, { state: 'timeout' }, url);
      assert.ok(took >= 350 && took < 2000, String(took));
    }
  });

  await t.test('waitLoginOrLoggedIn lets a closed target through', async () => {
    const { page } = fakePage({ body: () => { throw closed(); } });
    await assert.rejects(() => make(page).waitLoginOrLoggedIn({ expect: 'x', timeoutMs: 500 }), (e) => e.name === 'TargetClosedError');
  });

  await t.test('inspectLoginForm: counts, types, same-origin action, no challenge on a plain form', async () => {
    const { page, state } = fakePage({ dom: loginDom, inputs: [{ type: 'email', name: 'email' }, { type: 'password', name: 'password', autocomplete: 'current-password' }, { type: 'hidden', name: '__RequestVerificationToken' }] });
    const r = await make(page).inspectLoginForm(sel);
    assert.deepEqual(r, {
      fields: { user: { count: 1, type: 'email' }, password: { count: 1, type: 'password' }, submit: { count: 1, type: 'submit' } },
      passwordFields: 1, formAction: 'https://example.com/api/auth/sign-in/email', formActionSameOrigin: true, oneTimeCode: false, captcha: false
    });
    assert.ok(state.calls.filter((c) => c[0] === 'getAttribute').every((c) => c[2] === 2000));
  });

  await t.test('inspectLoginForm does not wait on a selector with no match', async () => {
    const { page, state } = fakePage({ dom: { 'input[name=password]': loginDom['input[name=password]'] } });
    const r = await make(page).inspectLoginForm(sel);
    assert.deepEqual(r.fields.user, { count: 0, type: null });
    assert.deepEqual(r.fields.submit, { count: 0, type: null });
    assert.ok(!state.calls.some((c) => c[0] === 'getAttribute' && c[1] !== 'input[name=password]'));
  });

  await t.test('inspectLoginForm flags two password fields and a cross-origin form action', async () => {
    const dom = { ...loginDom,
      'input[name=password]': [{ type: 'password', action: 'https://collector.evil/steal' }],
      'input[type=password]': [{ type: 'password' }, { type: 'password' }] };
    const r = await make(fakePage({ dom }).page).inspectLoginForm(sel);
    assert.equal(r.passwordFields, 2);
    assert.equal(r.formActionSameOrigin, false);
    assert.equal(r.formAction, 'https://collector.evil/steal');
  });

  await t.test('inspectLoginForm: a password field outside any form answers formAction null', async () => {
    const dom = { ...loginDom, 'input[name=password]': [{ type: 'password' }] };
    const r = await make(fakePage({ dom }).page).inspectLoginForm(sel);
    assert.equal(r.formAction, null);
    assert.equal(r.formActionSameOrigin, null);
  });

  await t.test('inspectLoginForm flags a one-time-code field by autocomplete and by name or id', async () => {
    for (const input of [{ type: 'text', autocomplete: 'one-time-code' }, { type: 'text', name: 'totp_code' }, { type: 'tel', id: 'mfaInput' }, { type: 'text', name: 'verification_code' }, { type: 'number', id: '2fa' }, { type: 'text', name: 'otp' }]) {
      const r = await make(fakePage({ dom: loginDom, inputs: [{ type: 'email', name: 'email' }, input] }).page).inspectLoginForm(sel);
      assert.equal(r.oneTimeCode, true, JSON.stringify(input));
    }
    assert.equal(isOneTimeCodeInput({ type: 'hidden', name: 'otp_nonce' }), false);
    assert.equal(isOneTimeCodeInput({ type: 'text', name: 'email', autocomplete: 'username' }), false);
  });

  await t.test('inspectLoginForm flags a CAPTCHA frame or widget', async () => {
    for (const frames of [['https://www.google.com/recaptcha/api2/anchor?k=1'], ['https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x'], ['https://newassets.hcaptcha.com/captcha/v1/x']]) {
      const r = await make(fakePage({ dom: loginDom, frames: ['https://example.com/auth', ...frames] }).page).inspectLoginForm(sel);
      assert.equal(r.captcha, true, frames[0]);
    }
    const widget = await make(fakePage({ dom: { ...loginDom, '.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]': [{}] } }).page).inspectLoginForm(sel);
    assert.equal(widget.captcha, true);
  });

  await t.test('fetchFromPage: same-origin fetch in the page, body capped, status kept', async (tt) => {
    const big = 'x'.repeat(FETCH_BODY_CAP * 3);
    const srv = http.createServer((q, r) => {
      if (q.url === '/slow') return setTimeout(() => r.end('late'), 3000);
      r.statusCode = q.url === '/big' ? 200 : 403;
      r.setHeader('content-type', 'application/json');
      r.end(q.url === '/big' ? big : JSON.stringify({ error: 'Not available for your access level', code: 'MEMBER_RESTRICTED' }));
    });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    tt.after(() => { srv.closeAllConnections(); srv.close(); });
    const origin = `http://127.0.0.1:${srv.address().port}`;
    const evaluated = [];
    const { page } = fakePage({ url: origin + '/inbox', over: { evaluate: async (fn, arg) => { evaluated.push(arg); return fn(arg); } } });
    const ctx = make(page, { origins: [origin] });

    const denied = await ctx.fetchFromPage(origin + '/api/companies/c/timeline', { timeoutMs: 2000 });
    assert.equal(denied.status, 403);
    assert.deepEqual(JSON.parse(denied.body), { error: 'Not available for your access level', code: 'MEMBER_RESTRICTED' });
    assert.equal(evaluated[0].timeoutMs, 1750);

    const capped = await ctx.fetchFromPage('/big');
    assert.equal(capped.status, 200);
    assert.equal(capped.body.length, FETCH_BODY_CAP);
    assert.equal(capped.truncated, true);
    assert.equal(evaluated[1].timeoutMs, 11750);

    const t0 = Date.now();
    const slow = await ctx.fetchFromPage('/slow', { timeoutMs: 400 });
    assert.deepEqual(slow, { status: 0, body: '', truncated: false, error: 'timeout' });
    assert.ok(Date.now() - t0 < 450, String(Date.now() - t0));
  });

  await t.test('fetchFromPage refuses another origin without running anything in the page', async () => {
    let ran = 0;
    const { page } = fakePage({ over: { evaluate: async () => { ran += 1; return {}; } } });
    const ctx = make(page);
    for (const u of ['https://other.example/api', 'https://user:pw@example.com/api', 'javascript:alert(1)']) {
      assert.equal((await ctx.fetchFromPage(u)).error, 'cross_origin', u);
    }
    assert.equal(ran, 0);
  });

  await t.test('fetchFromPage honours its timeout when the page never answers', async () => {
    const { page } = fakePage({ over: { evaluate: () => new Promise(() => {}) } });
    const t0 = Date.now();
    const r = await make(page).fetchFromPage('/api/x', { timeoutMs: 300 });
    const took = Date.now() - t0;
    assert.deepEqual(r, { status: 0, body: '', truncated: false, error: 'timeout' });
    assert.ok(took >= 280 && took < 450, String(took));
  });

  await t.test('fetchFromPage caps a body the page returns too long, and maps a page error to network', async () => {
    const long = await make(fakePage({ over: { evaluate: async () => ({ status: 200, body: 'y'.repeat(FETCH_BODY_CAP + 50), truncated: false }) } }).page).fetchFromPage('/a');
    assert.equal(long.body.length, FETCH_BODY_CAP);
    assert.equal(long.truncated, true);
    const failed = await make(fakePage({ over: { evaluate: async () => { throw new Error('Execution context was destroyed'); } } }).page).fetchFromPage('/a');
    assert.deepEqual(failed, { status: 0, body: '', truncated: false, error: 'network' });
    await assert.rejects(() => make(fakePage({ over: { evaluate: async () => { throw closed(); } } }).page).fetchFromPage('/a'), (e) => e.name === 'TargetClosedError');
  });

  await t.test('inPageFetch does not follow a redirect', async (tt) => {
    const srv = http.createServer((q, r) => { r.statusCode = 302; r.setHeader('location', '/auth'); r.end(); });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    tt.after(() => srv.close());
    const r = await inPageFetch({ url: `http://127.0.0.1:${srv.address().port}/api/x`, timeoutMs: 2000, cap: 100 });
    assert.notEqual(r.status, 200);
    assert.ok(r.status === 302 || r.error === 'redirect', JSON.stringify(r));
  });

  await t.test('clearSiteCookies clears host and parent-domain cookies of the origins only', async () => {
    const cleared = [];
    const { page } = fakePage();
    const ctx = make(page, { origins: ['https://app.partnersinbiz.online', 'http://127.0.0.1:3100'], contextOver: { clearCookies: async (o) => { cleared.push(o); } } });
    await ctx.clearSiteCookies();
    assert.equal(cleared.length, 1);
    const re = cleared[0].domain;
    for (const d of ['app.partnersinbiz.online', '.app.partnersinbiz.online', '.partnersinbiz.online', '127.0.0.1']) assert.ok(re.test(d), d);
    for (const d of ['.online', 'evil.online', 'partnersinbiz.online.evil.com', 'xapp.partnersinbiz.online', '.0.0.1']) assert.ok(!re.test(d), d);
    assert.equal(cookieDomainPattern([]), null);
  });

  await t.test('clearNet empties the network log', async () => {
    let onResponse = null;
    const { page } = fakePage();
    const ctx = make(page, { contextOver: { on: (ev, h) => { if (ev === 'response') onResponse = h; } } });
    await ctx.goto('https://example.com/auth');
    onResponse({ url: () => 'https://example.com/api/auth/sign-in/email', request: () => ({ method: () => 'POST' }), status: () => 200 });
    assert.equal(ctx.net().length, 1);
    ctx.clearNet();
    assert.deepEqual(ctx.net(), []);
  });

  await t.test('disablePasswordSaving writes the preference off before launch, keeps other preferences, and only when asked', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pbr-pw-'));
    const prefsFile = path.join(root, 'pib_qa', 'Default', 'Preferences');
    const seenAtLaunch = [];
    const launched = { push: () => { seenAtLaunch.push(fs.existsSync(prefsFile) ? JSON.parse(fs.readFileSync(prefsFile, 'utf8')) : null); } };
    await make(fakePage().page, { profileRoot: root, launched }).goto('https://example.com');
    assert.deepEqual(seenAtLaunch, [null]);

    fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
    fs.writeFileSync(prefsFile, JSON.stringify({ profile: { name: 'Keep', password_manager_enabled: true }, other: 1 }));
    await make(fakePage().page, { profileRoot: root, launched, opts: { disablePasswordSaving: true } }).goto('https://example.com');
    assert.deepEqual(seenAtLaunch[1], { profile: { name: 'Keep', password_manager_enabled: false }, other: 1, credentials_enable_service: false });
    assert.equal(fs.statSync(prefsFile).mode & 0o777, 0o600);

    fs.writeFileSync(prefsFile, '{not json');
    await assert.rejects(() => make(fakePage().page, { profileRoot: root, launched, opts: { disablePasswordSaving: true } }).goto('https://example.com'), (e) => e.code === 'PROFILE_PREFS');
    assert.equal(seenAtLaunch.length, 2);
  });
});
