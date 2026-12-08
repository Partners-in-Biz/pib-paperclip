#!/usr/bin/env node
// Local check, no login: in iOS Safari (Appium server running, see README) the fake mic is unlocked by a real tap,
// getUserMedia answers a live stream, and each noise clip reaches the plugin's measure (RMS x 4 per 2048-sample frame)
// at about the level noise.json asks for. Env: HARNESS_BASE_URL (default the board, any public page will do).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectWebKit } from "./webkit.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const base = (process.env.HARNESS_BASE_URL ?? "https://paperclip.partnersinbiz.online").replace(/\/$/, "");
const specs = JSON.parse(readFileSync(join(here, "noise.json"), "utf8"));
const page = await connectWebKit({ startUrl: `${base}/auth` });
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail ?? ""}`); if (!ok) failed += 1; };
try {
  await page.inject(readFileSync(join(here, "fake-mic.js"), "utf8"));
  await page.navigate(`${base}/auth`);
  await page.click("body"); // a real tap: the harness AudioContext is made and resumed inside it
  await page.evaluate(`navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { window.__s = s; return s.getAudioTracks().length; })`);
  check("harness context running after a tap", (await page.evaluate("window.__voiceHarness.context()?.state")) === "running", await page.evaluate("window.__voiceHarness.context()?.state"));
  // Measure on a second context, as the plugin does: peak frame level while the clip plays.
  await page.evaluate(`(() => {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    window.__ctx = ctx;
    document.addEventListener("touchend", () => void ctx.resume(), { capture: true });
    document.addEventListener("click", () => void ctx.resume(), { capture: true });
    const an = ctx.createAnalyser(); an.fftSize = 2048;
    ctx.createMediaStreamSource(window.__s).connect(an);
    const buf = new Float32Array(2048);
    window.__peak = 0; window.__sum = 0; window.__frames = 0;
    setInterval(() => { an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; const l = Math.min(1, Math.sqrt(s / buf.length) * 4); window.__peak = Math.max(window.__peak, l); window.__sum += l; window.__frames += 1; }, 85);
    return true; })()`);
  await page.click("body"); // the measuring context resumes inside a tap, as the plugin's does on Start
  check("measuring context running", (await page.evaluate("window.__ctx.state")) === "running", await page.evaluate("window.__ctx.state"));
  for (const spec of specs) {
    await page.evaluate("(() => { window.__peak = 0; window.__sum = 0; window.__frames = 0; return true; })()");
    await page.evaluate(`window.__voiceHarness.noise(${JSON.stringify(spec)})`);
    const peak = await page.evaluate("window.__peak");
    const mean = (await page.evaluate("window.__sum")) / Math.max(1, await page.evaluate("window.__frames"));
    const level = spec.kind === "hum" ? mean : peak; // a hum is steady; a cough or a click is one burst
    check(`${spec.name} (${spec.ms} ms) reaches level ${spec.level}`, level > 0.5 * spec.level && level < 1.6 * spec.level, `peak ${peak.toFixed(3)} mean ${mean.toFixed(3)}`);
  }
} finally {
  await page.close();
}
process.exit(failed ? 1 : 0);
