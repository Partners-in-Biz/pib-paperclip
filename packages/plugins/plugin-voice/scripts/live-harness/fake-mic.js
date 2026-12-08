// Fake microphone for the voice live harness (PAR-15051 T2). Injected with CDP
// `Page.addScriptToEvaluateOnNewDocument`, so it runs before the plugin's code on every page.
// - getUserMedia({audio}) answers a MediaStreamAudioDestinationNode stream on the harness's own AudioContext,
//   resumed inside the call (the call runs after the Start click, so the page has its user activation).
// - window.__voiceHarness.say(i) plays loaded clip i into that stream and resolves when it ends.
// - window.__voiceHarness.played counts AudioBufferSourceNode.start calls on any other context: the plugin's
//   playback only, never the harness clips.
(() => {
  if (window.__voiceHarness) return;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  let harnessCtx = null;
  let dest = null;
  const clips = [];
  const harness = { played: 0, clips };

  const ensure = () => {
    if (!harnessCtx) {
      harnessCtx = new Ctor();
      dest = harnessCtx.createMediaStreamDestination();
    }
    void harnessCtx.resume();
    return harnessCtx;
  };

  const realStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function start(...args) {
    if (this.context !== harnessCtx) harness.played += 1;
    return realStart.apply(this, args);
  };

  const media = navigator.mediaDevices;
  const realGum = media && media.getUserMedia ? media.getUserMedia.bind(media) : null;
  if (media) {
    media.getUserMedia = async (constraints) => {
      if (!constraints || !constraints.audio) {
        if (!realGum) throw new DOMException("No media", "NotFoundError");
        return realGum(constraints);
      }
      ensure();
      return dest.stream;
    };
  }

  /** Clip: {sampleRate, pcm16} with pcm16 as base64 little-endian mono samples. */
  harness.load = (index, clip) => {
    const bin = atob(clip.pcm16);
    const view = new DataView(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i += 1) view.setUint8(i, bin.charCodeAt(i));
    const samples = new Float32Array(bin.length / 2);
    for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(i * 2, true) / 32768;
    clips[index] = { sampleRate: clip.sampleRate, samples };
    return samples.length;
  };

  /** Plays clip i into the fake mic; resolves with its duration in ms once it has ended. */
  harness.say = (index) => {
    const clip = clips[index];
    if (!clip) return Promise.reject(new Error(`clip ${index} not loaded`));
    const ctx = ensure();
    const buffer = ctx.createBuffer(1, clip.samples.length, clip.sampleRate);
    buffer.copyToChannel(clip.samples, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(dest);
    return new Promise((resolve) => {
      source.onended = () => resolve(Math.round(buffer.duration * 1000));
      source.start();
    });
  };

  /**
   * Plays a noise clip into the fake mic and resolves with its duration in ms. `spec` is an entry of noise.json:
   * {kind: "hum"|"cough"|"click", level, ms, seed}. `level` is the plugin's own measure (RMS x 4 per frame,
   * src/ui/audio.ts), so a hum at 0.04 sits above the endpointer's speech threshold of 0.02. Seeded: same clip every run.
   */
  harness.noise = (spec) => {
    const ctx = ensure();
    const rate = ctx.sampleRate;
    const n = Math.max(1, Math.round((rate * spec.ms) / 1000));
    let seed = spec.seed >>> 0 || 1;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2147483648 - 1;
    };
    const out = new Float32Array(n);
    const rms = spec.level / 4;
    if (spec.kind === "hum") {
      // 50 Hz mains hum with harmonics, plus a little broadband air-conditioning hiss.
      for (let i = 0; i < n; i += 1) {
        const t = i / rate;
        out[i] = Math.sin(2 * Math.PI * 50 * t) + 0.5 * Math.sin(2 * Math.PI * 100 * t) + 0.25 * Math.sin(2 * Math.PI * 150 * t) + 0.3 * rnd();
      }
    } else if (spec.kind === "cough") {
      // Two or three throat bursts: band-limited noise with a fast attack and a ~120 ms decay.
      let low = 0;
      const bursts = [0, 0.22, 0.4].map((s) => Math.round(s * rate)).filter((s) => s < n);
      for (let i = 0; i < n; i += 1) {
        low += 0.35 * (rnd() - low);
        let env = 0;
        for (const s of bursts) if (i >= s) env = Math.max(env, Math.exp(-(i - s) / (0.12 * rate)) * Math.min(1, (i - s) / (0.01 * rate)));
        out[i] = (rnd() - 0.6 * low) * env;
      }
    } else if (spec.kind === "click") {
      // A door latch: a very short broadband tick, then a low thump.
      for (let i = 0; i < n; i += 1) {
        const t = i / rate;
        out[i] = rnd() * Math.exp(-t / 0.004) + 0.6 * Math.sin(2 * Math.PI * 90 * t) * Math.exp(-t / 0.05);
      }
    } else {
      return Promise.reject(new Error(`unknown noise kind ${spec.kind}`));
    }
    // Scale so the loudest 2048-sample frame has the asked level; a hum is steady so every frame is near it.
    let loudest = 0;
    for (let at = 0; at < n; at += 2048) {
      let sum = 0;
      const end = Math.min(n, at + 2048);
      for (let i = at; i < end; i += 1) sum += out[i] * out[i];
      loudest = Math.max(loudest, Math.sqrt(sum / (end - at)));
    }
    const gain = loudest > 0 ? rms / loudest : 0;
    for (let i = 0; i < n; i += 1) out[i] = Math.max(-1, Math.min(1, out[i] * gain));
    const buffer = ctx.createBuffer(1, n, rate);
    buffer.copyToChannel(out, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(dest);
    return new Promise((resolve) => {
      source.onended = () => resolve(Math.round(buffer.duration * 1000));
      source.start();
    });
  };

  // iOS Safari only lets an AudioContext start inside a user gesture. getUserMedia runs some awaits after the Start
  // tap, so make and resume the harness context inside the tap itself.
  for (const type of ["touchend", "pointerup", "click"]) document.addEventListener(type, () => ensure(), { capture: true, passive: true });

  harness.context = () => harnessCtx;
  window.__voiceHarness = harness;
})();
