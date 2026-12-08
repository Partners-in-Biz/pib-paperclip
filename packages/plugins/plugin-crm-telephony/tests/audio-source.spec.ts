import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { AUDIO_URL_TTL_SEC, makeR2AudioSource } from "../src/audio-source.js";
import type { PipelineStepCtx } from "../src/pipeline.js";
import type { R2Config } from "../src/r2-store.js";
import { deadRowCopyText } from "../src/pipeline.js";

const here = dirname(fileURLToPath(import.meta.url));

const cfg: R2Config = {
  accountId: "acct123",
  bucket: "tel-bucket",
  accessKeyId: "AKIDTEST",
  secretAccessKey: "secret-never-in-url",
  prefix: "crm-telephony",
};
const fixedNow = new Date("2026-12-08T10:00:00Z");

function stepCtx(row: Record<string, unknown>): PipelineStepCtx {
  return {
    ctx: {} as any,
    namespace: "ns",
    row: { id: "r1", call_sid: "CA1", recording_sid: "RE1", company_id: "c1", r2_key: "crm-telephony/recordings/CA1/RE1.wav", ...row } as any,
    deadline: new Date(fixedNow.getTime() + 240_000),
    extendLease: vi.fn(async () => true),
    isErased: async () => false,
  };
}

describe("R2 audio source", () => {
  it("returns a presigned R2 GET for the row's r2_key, valid 300 s, read with the company's config", async () => {
    const r2Config = vi.fn(async () => cfg);
    const source = makeR2AudioSource({ r2Config, now: () => fixedNow });
    const url = new URL(await source(stepCtx({})));

    expect(r2Config).toHaveBeenCalledWith(expect.anything(), "c1");
    expect(url.protocol).toBe("https:");
    expect(url.host).toBe("acct123.r2.cloudflarestorage.com");
    expect(url.pathname).toBe("/tel-bucket/crm-telephony/recordings/CA1/RE1.wav");
    expect(AUDIO_URL_TTL_SEC).toBe(300);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-Date")).toBe("20261208T100000Z");
    expect(url.searchParams.get("X-Amz-Credential")).toBe("AKIDTEST/20261208/auto/s3/aws4_request");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.toString()).not.toContain("secret-never-in-url");
  });

  it("throws without an R2 copy, a company, or an R2 config", async () => {
    const source = makeR2AudioSource({ r2Config: async () => cfg });
    await expect(source(stepCtx({ r2_key: null }))).rejects.toThrow(/r2_key missing/);
    await expect(source(stepCtx({ company_id: null }))).rejects.toThrow(/company_id/);
    await expect(makeR2AudioSource({ r2Config: async () => null })(stepCtx({}))).rejects.toThrow(/R2 not configured/);
  });

  it("the worker wires it into the transcribe step; the always-throwing stub is gone", () => {
    const worker = readFileSync(join(here, "../src/worker.ts"), "utf8");
    expect(worker).toContain("const audioUrl = makeR2AudioSource();");
    expect(worker).toContain("deepgram: makeTranscribeStep({ audioUrl })");
    expect(worker).not.toContain("R2 infrastructure not yet deployed");
  });
});

describe("dead-row text", () => {
  it("says the Twilio copy is gone and the R2 copy is kept until retention", () => {
    const text = deadRowCopyText("crm-telephony/recordings/CA1/RE1.wav");
    expect(text).toContain("The Twilio copy is gone");
    expect(text).toContain("R2 copy is kept until the company's retention period ends");
    expect(text).toContain("crm-telephony/recordings/CA1/RE1.wav");
    expect(text).not.toContain("still available on Twilio");
  });

  it("without an R2 copy it does not claim one exists", () => {
    const text = deadRowCopyText(null);
    expect(text).toContain("No R2 copy was stored");
    expect(text).not.toContain("kept until");
  });
});
