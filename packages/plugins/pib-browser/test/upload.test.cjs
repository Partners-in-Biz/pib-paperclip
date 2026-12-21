'use strict';
// Upload verb: approval-gated like click; the file must be a regular file under the upload root, 20 MB at most.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EXIT } = require('../src/exit-codes.cjs');
const { createDispatcher } = require('../src/dispatch.cjs');
const { checkUploadFile, MAX_UPLOAD_BYTES } = require('../src/upload-rules.cjs');
const { run } = require('../src/cli.cjs');
const { createFakeBrowser } = require('./fake-browser.cjs');

const sites = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sites.json'), 'utf8'));
const DASH = 'https://paperclip.partnersinbiz.online/PAR/dashboard';
const ID = 'pib:paperclip';
const req = (cmd, args) => ({ cmd, token: 'pcp_test_token_value', issue: 'PAR-3917', identity: ID, args });

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pib-upload-'));
const root = path.join(base, 'uploads');
fs.mkdirSync(root);
const good = path.join(root, 'a.png');
fs.writeFileSync(good, 'png');
const secret = path.join(base, 'secret.env');
fs.writeFileSync(secret, 'KEY=1');
fs.symlinkSync(secret, path.join(root, 'link.png'));
fs.mkdirSync(path.join(root, 'dir'));
const big = path.join(root, 'big.bin');
fs.writeFileSync(big, Buffer.alloc(MAX_UPLOAD_BYTES + 1));
const env = { PIB_BROWSER_UPLOAD_ROOT: root };
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

function harness({ label } = {}) {
  const fake = createFakeBrowser({ [DASH]: { text: 'New task' } });
  const browser = { newContext(o) { const c = fake.newContext(o); if (label) c.label = async () => label; return c; }, lastContext: () => fake.lastContext() };
  const { dispatch } = createDispatcher({
    authenticate: async () => ({ ok: true, agentId: 'a1', companyId: 'ca', issue: { id: 'i1', identifier: 'PAR-3917', companyId: 'ca' } }),
    browser, env,
    policy: { version: 1, agents: { a1: { identities: [ID] } }, identities: {} },
    sites, clock: () => new Date('2026-11-11T10:00:00Z'),
    verifyApproval: async () => ({ ok: true }),
    errorLog: { record() {} }
  });
  return { dispatch, last: () => fake.lastContext() };
}

test('rules: regular file in the root passes; escapes, symlink, directory, size, missing refuse', () => {
  const ok = checkUploadFile(good, { env });
  assert.equal(ok.ok, true);
  assert.equal(ok.path, fs.realpathSync(good));
  const reasons = (f) => checkUploadFile(f, { env }).reason;
  assert.equal(reasons(secret), 'file_outside_upload_root');
  assert.equal(reasons(path.join(root, '..', 'secret.env')), 'file_outside_upload_root');
  assert.equal(reasons(path.join(root, 'link.png')), 'file_outside_upload_root');
  assert.equal(reasons(path.join(root, 'dir')), 'file_not_regular');
  assert.equal(reasons(big), 'file_too_large');
  assert.equal(reasons(path.join(root, 'nope.png')), 'file_not_found');
  assert.equal(reasons(''), 'file_required');
  assert.equal(checkUploadFile(good, { env: { PIB_BROWSER_UPLOAD_ROOT: path.join(base, 'absent') } }).reason, 'upload_root_missing');
});

test('dispatch: upload on a safe selector uploads the real path', async () => {
  const h = harness();
  await h.dispatch(req('open'));
  const r = await h.dispatch(req('upload', { selector: 'input[type=file]', file: good }));
  assert.equal(r.exit, EXIT.DONE);
  assert.deepEqual(h.last().performed().filter((p) => p.cmd === 'upload'), [{ cmd: 'upload', selector: 'input[type=file]', file: fs.realpathSync(good) }]);
});

test('dispatch: destructive label needs approval (exit 8), then passes with one', async () => {
  const h = harness({ label: 'Delete everything' });
  await h.dispatch(req('open'));
  const refused = await h.dispatch(req('upload', { selector: '#up', file: good }));
  assert.equal(refused.exit, EXIT.NEEDS_APPROVAL);
  assert.equal(h.last().performed().some((p) => p.cmd === 'upload'), false);
  const ok = await h.dispatch(req('upload', { selector: '#up', file: good, approval: 'PAR-9' }));
  assert.equal(ok.exit, EXIT.DONE);
  assert.equal(h.last().performed().some((p) => p.cmd === 'upload'), true);
});

test('dispatch: daemon re-checks the file (escape, size) and the selector', async () => {
  const h = harness();
  await h.dispatch(req('open'));
  for (const [file, reason] of [[secret, 'file_outside_upload_root'], [big, 'file_too_large'], [path.join(root, 'link.png'), 'file_outside_upload_root']]) {
    const r = await h.dispatch(req('upload', { selector: '#up', file }));
    assert.deepEqual([r.exit, r.reason], [EXIT.USAGE, reason]);
  }
  assert.equal((await h.dispatch(req('upload', { file: good }))).reason, 'selector_required');
  assert.equal(h.last().performed().some((p) => p.cmd === 'upload'), false);
});

test('cli: refusals exit 2 with a reason and never reach the daemon', async () => {
  let sent = 0;
  const run1 = async (file) => {
    let err = '';
    const code = await run(['upload', '--identity', ID, '--issue', 'PAR-3917', '--selector', '#up', '--file', file],
      { ...env, PAPERCLIP_API_KEY: 'k' }, { send: async () => { sent++; return { exit: 0, ok: true }; }, stderr: { write: (s) => { err += s; } } });
    return { code, err };
  };
  for (const [file, reason] of [[secret, 'file_outside_upload_root'], [path.join(root, 'link.png'), 'file_outside_upload_root'], [big, 'file_too_large']]) {
    const r = await run1(file);
    assert.equal(r.code, 2);
    assert.match(r.err, new RegExp(reason));
  }
  assert.equal(sent, 0);
  assert.equal((await run1(good)).code, 0);
  assert.equal(sent, 1);
});
