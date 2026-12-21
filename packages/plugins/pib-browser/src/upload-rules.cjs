'use strict';
const nodeFs = require('node:fs');
const path = require('node:path');
const { EXIT } = require('./exit-codes.cjs');

// Under the daemon's RuntimeDirectory: both the CLI user (paperclip) and the daemon user (pib-browser, ProtectHome)
// reach it. The unit needs `install -d -o pib-browser -g paperclip -m 2770 /run/pib-browser/uploads`.
const DEFAULT_UPLOAD_ROOT = '/run/pib-browser/uploads';
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

// An agent's upload. Only a regular file whose real path (symlinks and `..` resolved) is inside the upload
// root, at most 20 MB. Checked in the CLI and again in the daemon. Returns the real path to hand to the driver.
function checkUploadFile(file, { fs = nodeFs, env = process.env } = {}) {
  const refuse = (reason) => ({ exit: EXIT.USAGE, ok: false, reason });
  if (!file || typeof file !== 'string' || file.includes('\0')) return refuse('file_required');
  let root;
  let real;
  try {
    root = fs.realpathSync(env.PIB_BROWSER_UPLOAD_ROOT || DEFAULT_UPLOAD_ROOT);
  } catch (e) {
    return refuse('upload_root_missing');
  }
  try {
    real = fs.realpathSync(path.resolve(file));
  } catch (e) {
    return refuse('file_not_found');
  }
  if (real !== root && !real.startsWith(root + path.sep)) return refuse('file_outside_upload_root');
  const st = fs.statSync(real);
  if (!st.isFile()) return refuse('file_not_regular');
  if (st.size > MAX_UPLOAD_BYTES) return refuse('file_too_large');
  return { ok: true, path: real };
}

module.exports = { checkUploadFile, DEFAULT_UPLOAD_ROOT, MAX_UPLOAD_BYTES };
