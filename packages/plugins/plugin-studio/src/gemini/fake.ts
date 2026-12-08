/**
 * The Gemini fake (PAR-16129, plan PAR-16114 T1 AC7). `PIB_STUDIO_FAKE_PROVIDER=1` and tests use it; it never calls
 * fetch, never reads a key and spends nothing. Answers are deterministic: the same body always gets the same id, output
 * and usage, and `get` rebuilds the answer from the id alone, so a fake job survives a worker restart.
 * Output shape is Google's: `steps[type=model_output].content[]` with base64 `data`.
 */
import { createHash } from "node:crypto";
import { FAKE_MUSIC_MP3 } from "../music/fake-mp3.js";
import { FAKE_OUTPUT_PNG_BASE64 } from "../provider.js";
// client.ts imports this file; GeminiReadError is only used at call time, so the import cycle is safe.
import { GeminiReadError, type GeminiClient, type GeminiCreateBody, type GeminiInteraction } from "./client.js";

/** Token counts every fake answer reports. */
export const FAKE_GEMINI_USAGE = Object.freeze({ total_input_tokens: 100, total_output_tokens: 1120, total_thought_tokens: 0 });

/** A 0.1 s mono 8 kHz 16-bit silent WAV. */
function fakeWav(): Uint8Array {
  const samples = 800;
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(samples * 2, 40);
  return new Uint8Array(b);
}

/** An `ftyp` box: enough for `sniffMime` to say video/mp4. Not playable; the fake only feeds tests and local runs. */
const FAKE_MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);

/** The fake's answer to a paired-prompt write: one json block that passes `parsePairedPrompts`. */
export const FAKE_PAIRED_ANSWER = [
  "```json",
  JSON.stringify({ image_prompt: { shot_type: "medium close-up", subject: "fake product on a table", lighting: "soft window light" }, video_prompt: { shot_type: "slow push-in", subject: "fake product on a table", sequence: ["hold on the product", "push in"] } }, null, 2),
  "```",
].join("\n");

/** A minimal valid editable SVG for fake `svg_layering` outputs. */
export const FAKE_OUTPUT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><g id="background"><rect width="1024" height="1024" fill="#111827"/></g><g id="title"><text x="64" y="160" fill="#ffffff" font-size="72">Fake SVG</text></g></svg>';

type FakeKind = "image" | "svg" | "layers" | "video" | "wav" | "mp3" | "text" | "paired";

const KIND_OF_ID = /^fake-(image|svg|layers|video|wav|mp3|text|paired)-[0-9a-f]{12}$/;

function kindFor(body: GeminiCreateBody): FakeKind {
  const type = body.response_format?.type;
  if (type === "image") {
    const genCfg = body.generation_config as { image_config?: { task?: string } } | undefined;
    if (genCfg?.image_config?.task === "svg_layering") return "svg";
    const inputText = Array.isArray(body.input)
      ? body.input.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join(" ")
      : typeof body.input === "string"
        ? body.input
        : "";
    if (/decompose .* into .* layers/i.test(inputText)) return "layers";
    return "image";
  }
  if (type === "video" || type === "text") return type;
  if (type === "audio") return "wav";
  // A paired-prompt write (gemini/write.ts) asks for one json block: the fake answers with a valid one.
  if (typeof body.system_instruction === "string" && body.system_instruction.includes("image_prompt")) return "paired";
  return body.model.startsWith("lyria-") ? "mp3" : "text";
}

function outputBlocks(kind: FakeKind): Array<Record<string, unknown>> {
  switch (kind) {
    case "image":
      return [{ type: "image", mime_type: "image/png", data: FAKE_OUTPUT_PNG_BASE64 }];
    case "svg":
      return [
        { type: "image", mime_type: "image/svg+xml", data: Buffer.from(FAKE_OUTPUT_SVG, "utf8").toString("base64") },
        { type: "image", mime_type: "image/png", data: FAKE_OUTPUT_PNG_BASE64 },
      ];
    case "layers":
      return [
        { type: "image", mime_type: "image/png", data: FAKE_OUTPUT_PNG_BASE64 },
        { type: "image", mime_type: "image/png", data: FAKE_OUTPUT_PNG_BASE64 },
        { type: "image", mime_type: "image/png", data: FAKE_OUTPUT_PNG_BASE64 },
      ];
    case "video":
      return [{ type: "video", mime_type: "video/mp4", data: Buffer.from(FAKE_MP4).toString("base64") }];
    case "wav":
      return [{ type: "audio", mime_type: "audio/wav", data: Buffer.from(fakeWav()).toString("base64") }];
    case "mp3":
      return [{ type: "audio", mime_type: "audio/mpeg", data: Buffer.from(FAKE_MUSIC_MP3).toString("base64") }];
    case "text":
      return [{ type: "text", text: "Fake Gemini answer." }];
    case "paired":
      return [{ type: "text", text: FAKE_PAIRED_ANSWER }];
  }
}

function completed(id: string, kind: FakeKind): GeminiInteraction {
  const body = { id, status: "completed", steps: [{ type: "model_output", content: outputBlocks(kind) }], usage: { ...FAKE_GEMINI_USAGE } };
  return { id, status: "completed", body };
}

export interface FakeGeminiCall {
  op: "create" | "get" | "remove";
  model?: string;
  id?: string;
}

export function fakeGeminiClient(): GeminiClient & { readonly calls: FakeGeminiCall[] } {
  const calls: FakeGeminiCall[] = [];
  return {
    fake: true,
    calls,
    async create(body) {
      calls.push({ op: "create", model: body.model });
      const kind = kindFor(body);
      const id = `fake-${kind}-${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 12)}`;
      if (body.background === true) return { ok: true, httpStatus: 200, interaction: { id, status: "in_progress", body: { id, status: "in_progress" } }, ms: 0 };
      return { ok: true, httpStatus: 200, interaction: completed(id, kind), ms: 0 };
    },
    async get(id) {
      calls.push({ op: "get", id });
      const kind = KIND_OF_ID.exec(id)?.[1] as FakeKind | undefined;
      if (!kind) throw new GeminiReadError("Gemini status read failed (HTTP 404).", 404);
      return completed(id, kind);
    },
    async remove(id) {
      calls.push({ op: "remove", id });
      return { ok: true, httpStatus: 200 };
    },
  };
}

