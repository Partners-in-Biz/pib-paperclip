#!/usr/bin/env node
// Server-side Gemini Live smoke (PAR-16709). No browser, no mic, no speaker.
// Mints the locked token with the plugin's own mintGeminiLiveToken (src/gemini-live.ts), opens one Live socket the
// way src/ui/live-transport-gemini.ts does, sends one prompt (text, or a 16 kHz mono 16-bit PCM wav), reads the reply.
// Prints one JSON object. The API key is read from env and never printed.
//
//   GEMINI_API_KEY=... node scripts/gemini-live-smoke.mjs [--text "Say hello"] [--wav file.wav] [--timeout-ms 30000]
//
// Not covered: browser mic capture, speaker playback, AudioWorklet, echo/interrupt UX.
import { build } from "esbuild";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const text = opt("text", "Reply with one short friendly sentence to say hello.");
const wavPath = opt("wav", "");
const timeoutMs = Number(opt("timeout-ms", "30000"));
const thinkingLevel = "LOW";

// Nominal rates (src/live-price.ts): audio in USD 3 / 1M tokens, audio out USD 12 / 1M. Estimate, not a bill.
const IN_MICRO_PER_TOKEN = 3;
const OUT_MICRO_PER_TOKEN = 12;
const SLICE_CAP_MICRO_USD = 430_000;

const result = {
  ok: false,
  model: null,
  liveProvider: "gemini",
  input: wavPath ? { kind: "wav", file: path.basename(wavPath) } : { kind: "text", chars: text.length },
  mintMs: null,
  firstAudioMs: null,
  fallbackReason: null,
  error: null,
  reply: { audioChunks: 0, audioBytes: 0, outputTranscript: "" },
  usageMetadata: null,
  cost: null,
  notCovered: "Browser mic capture, speaker playback, AudioWorklet and echo/interrupt UX are not covered.",
};

const finish = (code) => {
  console.log(JSON.stringify(result, null, 2));
  process.exit(code);
};
const fail = (stage, message) => {
  result.error = { stage, message: String(message).replaceAll(apiKey ?? "\u0000", "[key]") };
  result.fallbackReason = stage === "key" ? "no_key" : stage === "mint" ? "mint_failed" : "engine_error";
  finish(1);
};

const apiKey = process.env.GEMINI_VOICE_API_KEY || process.env.GEMINI_API_KEY;
if (!apiKey) fail("key", "No GEMINI_VOICE_API_KEY or GEMINI_API_KEY in the environment.");

const tmp = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "gemini-live-smoke-"));
let lib;
try {
  const out = path.join(tmp, "lib.mjs");
  await build({
    stdin: {
      contents: `export * from "./gemini-live.ts"; export * from "./namespace.ts";`,
      resolveDir: path.join(root, "src"),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: out,
    logLevel: "silent",
    plugins: [
      {
        // Sources import siblings as "./x.js"; resolve those to the .ts files.
        name: "ts-ext",
        setup(b) {
          b.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (a) => ({ path: path.resolve(a.resolveDir, a.path.replace(/\.js$/, ".ts")) }));
        },
      },
    ],
  });
  lib = await import(pathToFileURL(out).href);
} catch (e) {
  rmSync(tmp, { recursive: true, force: true });
  fail("build", e?.message ?? e);
}
rmSync(tmp, { recursive: true, force: true });
result.model = lib.GEMINI_LIVE_MODEL;

// 1. Mint, same call the board's `live-token` action makes.
let minted;
const t0 = Date.now();
try {
  minted = await lib.mintGeminiLiveToken(apiKey, { voice: "Puck", language: "en", thinkingLevel, keyterms: [], proactiveVideo: false });
  result.mintMs = Date.now() - t0;
} catch (e) {
  result.mintMs = Date.now() - t0;
  result.error = { stage: "mint", status: e?.status ?? null, message: String(e?.message ?? e).replaceAll(apiKey, "[key]") };
  result.fallbackReason = "mint_failed";
  finish(1);
}

// 2. One Live session.
const ws = new WebSocket(`${lib.GEMINI_LIVE_WS_URL}?access_token=${encodeURIComponent(minted.token)}`);
const send = (frame) => ws.send(JSON.stringify(frame));
let sentAt = 0;
let usage = null;
const timer = setTimeout(() => {
  result.error = { stage: "engine", message: `No complete reply within ${timeoutMs} ms.` };
  result.fallbackReason = result.reply.audioChunks ? null : "no_answer";
  done(1);
}, timeoutMs);

function done(code) {
  clearTimeout(timer);
  try {
    ws.close();
  } catch {
    // already closed
  }
  if (usage) {
    result.usageMetadata = usage;
    const sumDetails = (list) => (Array.isArray(list) ? list.reduce((n, d) => n + Number(d.tokenCount ?? 0), 0) : null);
    const promptTokens = Number(usage.promptTokenCount ?? sumDetails(usage.promptTokensDetails) ?? 0);
    const outTokens = Number(usage.responseTokenCount ?? usage.candidatesTokenCount ?? sumDetails(usage.responseTokensDetails) ?? 0);
    const thoughtTokens = Number(usage.thoughtsTokenCount ?? 0);
    const micro = promptTokens * IN_MICRO_PER_TOKEN + (outTokens + thoughtTokens) * OUT_MICRO_PER_TOKEN;
    result.cost = {
      basis: "nominal audio rates from src/live-price.ts (in USD 3/1M, out+thought USD 12/1M); an estimate, not a bill",
      promptTokens,
      outputTokens: outTokens,
      thoughtTokens,
      microUsd: micro,
      usd: micro / 1e6,
      sliceCapUsd: SLICE_CAP_MICRO_USD / 1e6,
      withinCap: micro <= SLICE_CAP_MICRO_USD,
    };
  }
  result.ok = code === 0 && result.firstAudioMs !== null;
  finish(result.ok ? 0 : 1);
}

ws.addEventListener("open", () => {
  send({ setup: { systemInstruction: { parts: [{ text: "You are a concise voice assistant. Answer in one short sentence." }] }, sessionResumption: {} } });
});
ws.addEventListener("error", () => {
  if (!result.error) result.error = { stage: "engine", message: "WebSocket error before reply." };
  result.fallbackReason = "engine_error";
  done(1);
});
ws.addEventListener("close", (ev) => {
  if (!result.ok && result.firstAudioMs === null && !result.error) {
    result.error = { stage: "engine", message: `Socket closed before first audio (code ${ev.code}${ev.reason ? `, ${String(ev.reason).replaceAll(apiKey, "[key]")}` : ""}).` };
    result.fallbackReason = "engine_closed";
    done(1);
  }
});
ws.addEventListener("message", async (ev) => {
  let raw = ev.data;
  if (raw instanceof Blob) raw = await raw.text();
  else if (raw instanceof ArrayBuffer) raw = Buffer.from(raw).toString("utf8");
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (msg.setupComplete !== undefined) {
    sentAt = Date.now();
    if (wavPath) {
      const wav = readFileSync(wavPath);
      const pcm = wav.subarray(44); // canonical 44-byte header: 16 kHz mono s16le expected
      send({ realtimeInput: { audio: { data: pcm.toString("base64"), mimeType: "audio/pcm;rate=16000" } } });
      send({ realtimeInput: { audioStreamEnd: true } });
    } else {
      send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } });
    }
    return;
  }
  if (msg.usageMetadata) usage = msg.usageMetadata;
  const sc = msg.serverContent;
  if (sc) {
    for (const part of sc.modelTurn?.parts ?? []) {
      const inline = part.inlineData;
      if (inline && typeof inline.data === "string" && String(inline.mimeType ?? "").startsWith("audio/")) {
        if (result.firstAudioMs === null) result.firstAudioMs = Date.now() - sentAt;
        result.reply.audioChunks += 1;
        result.reply.audioBytes += Buffer.from(inline.data, "base64").length;
      }
    }
    if (sc.outputTranscription?.text) result.reply.outputTranscript += sc.outputTranscription.text;
    if (sc.turnComplete === true) {
      // usageMetadata can arrive just after turnComplete; give it a moment.
      setTimeout(() => done(0), 1500);
    }
  }
  if (msg.error) {
    result.error = { stage: "engine", message: String(JSON.stringify(msg.error)).replaceAll(apiKey, "[key]") };
    result.fallbackReason = "engine_error";
    done(1);
  }
});
