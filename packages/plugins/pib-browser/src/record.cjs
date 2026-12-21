'use strict';
const nodeFs = require('node:fs');
const cp = require('node:child_process');
const { evidencePath } = require('./shot.cjs');

const FFMPEG = '/usr/bin/ffmpeg';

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
  const r = spawnSync(ffmpeg, ['-y', '-i', webm, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: 'ignore' });
  if (r.error || r.status !== 0) {
    try { fs.rmSync(out, { force: true }); } catch (e) {}
    return { ok: false, webm, reason: r.error ? `ffmpeg_unavailable: ${r.error.code || r.error.message}` : `ffmpeg_failed: exit ${r.status}` };
  }
  try { fs.rmSync(webm, { force: true }); } catch (e) {}
  return { ok: true, path: out };
}

module.exports = { convertRecording };
