'use strict';
// PAR-16262: a second open on an identity that is already open is identity_busy, not browser_launch_failed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EXIT } = require('../src/exit-codes.cjs');
const { createDispatcher } = require('../src/dispatch.cjs');
const { createFakeBrowser } = require('./fake-browser.cjs');

const sites = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sites.json'), 'utf8'));
const DASH = 'https://paperclip.partnersinbiz.online/PAR/dashboard';
const ID = 'pib:paperclip';
const req = (cmd, token) => ({ cmd, token, issue: 'PAR-1', identity: ID });

function setup(browserOverride) {
  const fake = createFakeBrowser({ [DASH]: { text: 'New task' } });
  const waits = [];
  const { dispatch, sessions } = createDispatcher({
    authenticate: async ({ token }) => ({ ok: true, agentId: token, companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-1', companyId: 'ca' } }),
    browser: browserOverride || fake,
    policy: { version: 1, agents: { a1: { identities: [ID] }, a2: { identities: [ID] } }, identities: {} },
    sites,
    clock: () => new Date(),
    errorLog: { record: () => {} },
    waiting: { record: (...a) => waits.push(a) }
  });
  return { dispatch, sessions, waits };
}

test('second agent open on a held identity is identity_busy; no waiting task; works after close', async () => {
  const { dispatch, sessions, waits } = setup();
  assert.equal((await dispatch(req('open', 'a1'))).ok, true);
  const r = await dispatch(req('open', 'a2'));
  assert.equal(r.exit, EXIT.NO_BROWSER);
  assert.match(r.reason, /^identity_busy: pib:paperclip .*agent a1/);
  assert.equal(waits.length, 0);
  assert.equal(sessions.size, 1);
  assert.equal((await dispatch(req('close', 'a1'))).ok, true);
  assert.equal((await dispatch(req('open', 'a2'))).ok, true);
});

test('Chromium "existing browser session" launch error maps to identity_busy', async () => {
  const { dispatch, waits } = setup({
    newContext: () => ({ goto: async () => { throw Object.assign(new Error('Opening in existing browser session.'), { code: 'NO_BROWSER' }); }, close: async () => {} })
  });
  const r = await dispatch(req('open', 'a1'));
  assert.equal(r.reason, 'identity_busy');
  assert.equal(waits.length, 0);
});
