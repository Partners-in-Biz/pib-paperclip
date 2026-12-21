'use strict';
const nodeFs = require('node:fs');
const cp = require('node:child_process');
const { evidencePath } = require('./shot.cjs');

const FFMPEG = '/usr/bin/ffmpeg';
const FFMPEG_TIMEOUT_MS = 120000;
// Shared by the daemon (writes the webm) and the CLI (converts and deletes it): not under /home (hidden from the
// daemon) and not the daemon's PrivateTmp (hidden from the CLI).
const DEFAULT_RECORD_DIR = '/run/pib-browser/recordings';
const STALE_MS = 24 * 3600 * 1000;

// A fresh group-accessible dir per session; old pib-rec-* dirs (sessions the daemon closed itself) are swept.
function makeRecordDir({ env = process.env, fs = nodeFs, now = Date.now() } = {}) {
  const base = env.PIB_BROWSER_RECORD_DIR || DEFAULT_RECORD_DIR;
  fs.mkdirSync(base, { recursive: true, mode: 0o770 });
  try {
    for (const name of fs.readdirSync(base)) {
      if (!name.startsWith('pib-rec-')) continue;
      const p = require('node:path').join(base, name);
      try { if (now - fs.statSync(p).mtimeMs > STALE_MS) fs.rmSync(p, { recursive: true, force: true }); } catch (e) {}
    }
  } catch (e) {}
  const dir = fs.mkdtempSync(require('node:path').join(base, 'pib-rec-'));
  fs.chmodSync(dir, 0o770);
  return dir;
}


// On `close` of a recorded session: webm -> mp4 (libx264, yuv420p, +faststart) in the evidence folder, then the
// webm is deleted. On any failure the webm stays and the reason comes back, so no recording is lost.
function convertRecording({ webm, root, issue, step = 'session', now = new Date(), fs = nodeFs, spawnSync = cp.spawnSync, ffmpeg = FFMPEG }) {
  let out;
  try {
    out = evidencePath({ root, issue, step, now, ext: 'mp4' });
    fs.mkdirSync(require('node:path').dirname(out), { recursive: true, mode: 0o750 });
  } catch (e) {
    return { ok: false, webm, reason: 'invalid_path' };
  }
  if (!/\.webm$/.test(String(webm))) return { ok: false, webm, reason: 'not_a_webm' };
  const r = spawnSync(ffmpeg, ['-y', '-i', webm, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: ['ignore', 'ignore', 'pipe'], timeout: FFMPEG_TIMEOUT_MS, encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    try { fs.rmSync(out, { force: true }); } catch (e) {}
    let reason;
    if (r.error && r.error.code === 'ETIMEDOUT') reason = 'ffmpeg_failed: timeout';
    else if (r.error) reason = `ffmpeg_unavailable: ${r.error.code || r.error.message}`;
    else {
      const last = String(r.stderr || '').trim().split('\n').pop();
      reason = `ffmpeg_failed: exit ${r.status}${last ? ` (${last.slice(0, 200)})` : ''}`;
    }
    return { ok: false, webm, reason };
  }
  try { fs.rmSync(webm, { force: true }); } catch (e) {}
  try { fs.rmdirSync(require('node:path').dirname(webm)); } catch (e) {}
  return { ok: true, path: out };
}

module.exports = { convertRecording, makeRecordDir, DEFAULT_RECORD_DIR };
