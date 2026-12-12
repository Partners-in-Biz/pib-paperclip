/**
 * PAR-16199 plan rev 4, "T1 acceptance", for `gemini-files.ts`. Fake fetch only: no network, no real data.
 */
import { describe, expect, it } from "vitest";
import {
  GEMINI_CANARY_TTL_MS,
  GeminiFilesError,
  audioPart,
  deleteGeminiFile,
  documentPart,
  geminiBackgroundState,
  geminiDeleteInteraction,
  geminiFileDisplayName,
  geminiFilePrefix,
  geminiFileState,
  geminiInteract,
  geminiReadBackground,
  geminiStartBackground,
  paidTierCanary,
  sweepGeminiFiles,
  uploadGeminiFile,
  withGeminiFile,
  type GeminiFetch,
  type UploadGeminiFileOptions,
} from "../src/gemini-files.js";

// Values that must never show up in a log line or an error message.
const KEY = "AIza-test-key-SECRET-123";
const SESSION = "upload_id=SESSION-SECRET-9";
const UPLOAD_URL = `https://generativelanguage.googleapis.com/upload/v1beta/files?${SESSION}`;
const FILE = "files/abc123secret";
const URI = "https://generativelanguage.googleapis.com/v1beta/files/abc123secret";
const PROMPT = "PROMPT-SECRET transcribe the call";
const OUTPUT = "OUTPUT-SECRET the caller said hello";
const DISPLAY = "pib-telephony-company1-uuid-secret";

type Call = { url: string; init: RequestInit };
type Route = (call: Call, n: number) => Response | Promise<Response>;

function fakeFetch(route: Route) {
  const calls: Call[] = [];
  const impl: GeminiFetch = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return route(call, calls.length);
  };
  return { impl, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const leaks: string[] = [];
const log = (event: string, fields: Record<string, unknown>) => {
  leaks.push(`${event} ${JSON.stringify(fields)}`);
};
const SECRETS = [KEY, SESSION, "SESSION-SECRET", FILE, "abc123secret", PROMPT, OUTPUT, DISPLAY, "pageToken", "tok-2"];
function assertClean(text: string) {
  for (const s of SECRETS) expect(text).not.toContain(s);
}

function uploadRoute(opts: { uploadUrl?: string | null; states?: string[]; finalizeStatus?: number } = {}): Route {
  let polls = 0;
  return ({ url, init }) => {
    if (url.endsWith("/upload/v1beta/files") && init.method === "POST") {
      const headers: Record<string, string> = {};
      if (opts.uploadUrl !== null) headers["x-goog-upload-url"] = opts.uploadUrl ?? UPLOAD_URL;
      return json({}, 200, headers);
    }
    if (url === UPLOAD_URL || url === opts.uploadUrl) {
      const states = opts.states ?? ["ACTIVE"];
      return json({ file: { name: FILE, uri: URI, mimeType: "audio/wav", state: states[0] } }, opts.finalizeStatus ?? 200);
    }
    if (url.endsWith(`/v1beta/${FILE}`) && init.method === "GET") {
      const states = opts.states ?? ["ACTIVE"];
      polls += 1;
      return json({ name: FILE, uri: URI, state: states[Math.min(polls, states.length - 1)] });
    }
    if (url.endsWith(`/v1beta/${FILE}`) && init.method === "DELETE") return json({});
    return json({ error: { status: "NOT_FOUND" } }, 404);
  };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) };
}

function uploadOpts(impl: GeminiFetch, extra: Partial<UploadGeminiFileOptions> = {}): UploadGeminiFileOptions {
  const c = clock();
  return {
    apiKey: KEY,
    fetchImpl: impl,
    log,
    bytes: new Uint8Array([1, 2, 3, 4]),
    mimeType: "audio/wav",
    displayName: DISPLAY,
    deadline: c.now() + 60_000,
    now: c.now,
    sleep: c.sleep,
    ...extra,
  };
}

async function errorOf(p: Promise<unknown>): Promise<GeminiFilesError> {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(GeminiFilesError);
    assertClean(String((error as Error).message));
    return error as GeminiFilesError;
  }
  throw new Error("expected a throw");
}

describe("uploadGeminiFile", () => {
  it("passes the very same Uint8Array to native fetch, with redirect:error on every call", async () => {
    const { impl, calls } = fakeFetch(uploadRoute());
    const bytes = new Uint8Array([9, 8, 7]);
    const file = await uploadGeminiFile(uploadOpts(impl, { bytes }));
    expect(file).toEqual({ name: FILE, uri: URI, mimeType: "audio/wav" });
    const upload = calls.find((c) => c.url === UPLOAD_URL)!;
    expect(upload.init.body).toBe(bytes);
    expect((upload.init.headers as Record<string, string>)["X-Goog-Upload-Command"]).toBe("upload, finalize");
    expect((upload.init.headers as Record<string, string>)["x-goog-api-key"]).toBeUndefined();
    const start = calls[0];
    expect((start.init.headers as Record<string, string>)["x-goog-api-key"]).toBe(KEY);
    expect(JSON.parse(String(start.init.body))).toEqual({ file: { display_name: DISPLAY } });
    for (const c of calls) expect(c.init.redirect).toBe("error");
  });

  it.each([
    ["http", "http://generativelanguage.googleapis.com/upload?x=1"],
    ["another host", "https://evil.example.com/upload?x=1"],
    ["a look-alike host", "https://generativelanguage.googleapis.com.evil.example/upload"],
    ["credentials in the URL", "https://u:p@generativelanguage.googleapis.com/upload"],
    ["another port", "https://generativelanguage.googleapis.com:8443/upload"],
    ["garbage", "not a url"],
  ])("refuses an upload URL with %s before any bytes go out", async (_label, bad) => {
    const { impl, calls } = fakeFetch(uploadRoute({ uploadUrl: bad }));
    const error = await errorOf(uploadGeminiFile(uploadOpts(impl)));
    expect(error.code).toBe("upload_url_rejected");
    expect(calls).toHaveLength(1);
    expect(calls.some((c) => c.init.body instanceof Uint8Array)).toBe(false);
  });

  it("refuses a start answer with no upload URL", async () => {
    const { impl, calls } = fakeFetch(uploadRoute({ uploadUrl: null }));
    expect((await errorOf(uploadGeminiFile(uploadOpts(impl)))).code).toBe("upload_url_rejected");
    expect(calls).toHaveLength(1);
  });

  it("polls until ACTIVE", async () => {
    const { impl, calls } = fakeFetch(uploadRoute({ states: ["PROCESSING", "PROCESSING", "ACTIVE"] }));
    await uploadGeminiFile(uploadOpts(impl));
    expect(calls.filter((c) => c.init.method === "GET")).toHaveLength(2);
  });

  it("stops the ACTIVE poll at the deadline and deletes the file", async () => {
    const { impl, calls } = fakeFetch(uploadRoute({ states: ["PROCESSING"] }));
    const c = clock();
    const error = await errorOf(uploadGeminiFile(uploadOpts(impl, { now: c.now, sleep: c.sleep, deadline: c.now() + 10_000, pollMs: 2_000 })));
    expect(error.code).toBe("deadline");
    expect(calls.filter((x) => x.init.method === "GET").length).toBeLessThanOrEqual(5);
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });

  it("stops on FAILED and deletes the file", async () => {
    const { impl, calls } = fakeFetch(uploadRoute({ states: ["PROCESSING", "FAILED"] }));
    expect((await errorOf(uploadGeminiFile(uploadOpts(impl)))).code).toBe("file_failed");
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });

  it("refuses to start once the deadline has passed", async () => {
    const { impl, calls } = fakeFetch(uploadRoute());
    const c = clock();
    expect((await errorOf(uploadGeminiFile(uploadOpts(impl, { now: c.now, deadline: c.now() - 1 })))).code).toBe("deadline");
    expect(calls).toHaveLength(0);
  });

  it("refuses an empty body, a bad type and a display name that is not ours", async () => {
    const { impl } = fakeFetch(uploadRoute());
    expect((await errorOf(uploadGeminiFile(uploadOpts(impl, { bytes: new Uint8Array(0) })))).code).toBe("bad_input");
    expect((await errorOf(uploadGeminiFile(uploadOpts(impl, { mimeType: "audio wav" })))).code).toBe("bad_input");
    expect((await errorOf(uploadGeminiFile(uploadOpts(impl, { displayName: "Jane Smith call.wav" })))).code).toBe("bad_input");
  });

  it("reports a failed finalize by status only", async () => {
    const { impl } = fakeFetch(uploadRoute({ finalizeStatus: 500 }));
    const error = await errorOf(uploadGeminiFile(uploadOpts(impl)));
    expect(error.code).toBe("http_error");
    expect(error.httpStatus).toBe(500);
  });
});

describe("display names", () => {
  it("builds pib-<plugin>-<company 8>-<uuid> and the matching prefix", () => {
    const name = geminiFileDisplayName("crm-telephony", "B2B8F471-edba-4d05", "11111111-2222");
    expect(name).toBe("pib-crm-telephony-b2b8f471-11111111-2222");
    expect(geminiFilePrefix("crm-telephony", "B2B8F471-edba-4d05")).toBe("pib-crm-telephony-b2b8f471-");
    expect(geminiFileDisplayName("x", "c")).toMatch(/^pib-x-c-[0-9a-f-]{36}$/);
  });
});

describe("file state and delete", () => {
  it.each([403, 404])("GET %i on our own file means gone", async (status) => {
    const { impl } = fakeFetch(() => json({ error: { status: "PERMISSION_DENIED" } }, status));
    expect(await geminiFileState({ apiKey: KEY, fetchImpl: impl }, FILE)).toBe("gone");
  });

  it.each([200, 204, 403, 404])("DELETE %i means gone", async (status) => {
    const { impl, calls } = fakeFetch(() => new Response(null, { status }));
    expect(await deleteGeminiFile({ apiKey: KEY, fetchImpl: impl, log }, FILE)).toEqual({ gone: true, httpStatus: status });
    expect(calls[0].init.redirect).toBe("error");
  });

  it("a DELETE that fails or throws is not gone and never throws", async () => {
    expect(await deleteGeminiFile({ apiKey: KEY, fetchImpl: fakeFetch(() => json({}, 500)).impl, log }, FILE)).toEqual({ gone: false, httpStatus: 500 });
    const throwing: GeminiFetch = async () => {
      throw new TypeError(`fetch failed ${URI}?key=${KEY}`);
    };
    expect(await deleteGeminiFile({ apiKey: KEY, fetchImpl: throwing, log }, FILE)).toEqual({ gone: false, httpStatus: null });
    expect(await deleteGeminiFile({ apiKey: KEY, fetchImpl: throwing, log }, "../../etc")).toEqual({ gone: false, httpStatus: null });
  });

  it("GET 500 throws with the status only", async () => {
    const { impl } = fakeFetch(() => json({ error: { message: OUTPUT } }, 500));
    expect((await errorOf(geminiFileState({ apiKey: KEY, fetchImpl: impl }, FILE))).httpStatus).toBe(500);
  });
});

describe("withGeminiFile", () => {
  it("deletes on success", async () => {
    const { impl, calls } = fakeFetch(uploadRoute());
    expect(await withGeminiFile(uploadOpts(impl), async (f) => f.uri)).toBe(URI);
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });

  it("deletes on a throw", async () => {
    const { impl, calls } = fakeFetch(uploadRoute());
    await expect(
      withGeminiFile(uploadOpts(impl), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });

  it("deletes on timeout, while fn is still running", async () => {
    const { impl, calls } = fakeFetch(uploadRoute());
    const now = Date.now();
    const error = await errorOf(withGeminiFile(uploadOpts(impl, { now: () => Date.now(), deadline: now + 30 }), () => new Promise<never>(() => undefined)));
    expect(error.code).toBe("deadline");
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });
});

describe("sweepGeminiFiles", () => {
  it("follows pageToken, deletes only its own prefix older than 10 minutes, with the key it is given", async () => {
    const now = Date.parse("2026-12-08T10:00:00Z");
    const old = "2026-12-08T09:45:00Z";
    const fresh = "2026-12-08T09:55:00Z";
    const prefix = "pib-crm-telephony-b2b8f471-";
    const { impl, calls } = fakeFetch(({ url, init }) => {
      if (init.method === "DELETE") return new Response(null, { status: 200 });
      const token = new URL(url).searchParams.get("pageToken");
      if (!token)
        return json({
          files: [
            { name: "files/own-old-1", displayName: `${prefix}a`, createTime: old },
            { name: "files/own-fresh", displayName: `${prefix}b`, createTime: fresh },
            { name: "files/other-co", displayName: "pib-crm-telephony-99999999-c", createTime: old },
          ],
          nextPageToken: "tok-2",
        });
      return json({
        files: [
          { name: "files/own-old-2", displayName: `${prefix}d`, createTime: old },
          { name: "files/foreign", displayName: "someone-else", createTime: old },
          { name: "files/no-time", displayName: `${prefix}e` },
        ],
      });
    });
    const result = await sweepGeminiFiles({ apiKey: "company-key-7", fetchImpl: impl, prefix, now: () => now, log });
    expect(result).toEqual({ listed: 6, deleted: 2, failed: 0, pages: 2, complete: true });
    const lists = calls.filter((c) => c.init.method === "GET");
    expect(new URL(lists[1].url).searchParams.get("pageToken")).toBe("tok-2");
    expect(calls.filter((c) => c.init.method === "DELETE").map((c) => c.url.split("/v1beta/")[1])).toEqual(["files/own-old-1", "files/own-old-2"]);
    for (const c of calls) {
      expect((c.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("company-key-7");
      expect(c.init.redirect).toBe("error");
    }
  });

  it("a failed list page stops the listing and still deletes what it found", async () => {
    const { impl, calls } = fakeFetch(({ url, init }) => {
      if (init.method === "DELETE") return new Response(null, { status: 403 });
      if (new URL(url).searchParams.get("pageToken")) return json({}, 503);
      return json({ files: [{ name: "files/own-old", displayName: "pib-acc-c1-x", createTime: "2020-01-01T00:00:00Z" }], nextPageToken: "tok-2" });
    });
    const result = await sweepGeminiFiles({ apiKey: KEY, fetchImpl: impl, prefix: "pib-acc-c1-", log });
    expect(result).toMatchObject({ deleted: 1, complete: false, pages: 1 });
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });

  it("stops at its deadline without throwing; the next run picks up the rest", async () => {
    const c = clock(Date.parse("2026-12-08T10:00:00Z"));
    const files = [1, 2, 3].map((i) => ({ name: `files/own-${i}`, displayName: `pib-acc-c1-${i}`, createTime: "2026-12-08T09:00:00Z" }));
    const { impl, calls } = fakeFetch(({ init }) => {
      c.advance(1_000);
      return init.method === "DELETE" ? new Response(null, { status: 200 }) : json({ files });
    });
    const result = await sweepGeminiFiles({ apiKey: KEY, fetchImpl: impl, prefix: "pib-acc-c1-", now: c.now, deadline: c.now() + 2_500 });
    // List ends at +1 s, deletes end at +2 s and +3 s; the third delete would start past +2.5 s.
    expect(result).toEqual({ listed: 3, deleted: 2, failed: 0, pages: 1, complete: false });
    expect(calls).toHaveLength(3);
    const late = await sweepGeminiFiles({ apiKey: KEY, fetchImpl: impl, prefix: "pib-acc-c1-", now: c.now, deadline: c.now() });
    expect(late).toEqual({ listed: 0, deleted: 0, failed: 0, pages: 0, complete: false });
  });

  it("refuses a prefix that is not ours", async () => {
    const { impl } = fakeFetch(() => json({}));
    expect((await errorOf(sweepGeminiFiles({ apiKey: KEY, fetchImpl: impl, prefix: "" }))).code).toBe("bad_input");
    expect((await errorOf(sweepGeminiFiles({ apiKey: KEY, fetchImpl: impl, prefix: "files" }))).code).toBe("bad_input");
  });
});

const answer = (status: string, text: string | null, usage = { total_input_tokens: 100, total_output_tokens: 20, total_thought_tokens: 5 }) => ({
  id: "int-1",
  status,
  usage,
  steps: [{ type: "thought", content: [{ type: "text", text: "thinking" }] }, ...(text ? [{ type: "model_output", content: [{ type: "text", text }] }] : [])],
});
const interactOpts = (impl: GeminiFetch) => ({
  apiKey: KEY,
  fetchImpl: impl,
  log,
  model: "gemini-4-hydrogen",
  input: [audioPart(URI, "audio/wav"), { type: "text", text: PROMPT }],
  responseSchema: { type: "object" },
  maxOutputTokens: 4_700,
  thinking: "low" as const,
});

describe("geminiInteract (blocking)", () => {
  it("sends store:false, no background, the hard output limit and the schema; returns text and usage", async () => {
    const { impl, calls } = fakeFetch(() => json(answer("completed", OUTPUT)));
    const out = await geminiInteract(interactOpts(impl));
    expect(out).toMatchObject({ ok: true, text: OUTPUT, usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 5 } });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ model: "gemini-4-hydrogen", store: false, generation_config: { max_output_tokens: 4_700, thinking_level: "low" } });
    expect(body.background).toBeUndefined();
    expect(body.response_format).toEqual({ type: "text", mime_type: "application/json", schema: { type: "object" } });
    expect(calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls[0].init.redirect).toBe("error");
    expect((calls[0].init.headers as Record<string, string>)["Api-Revision"]).toBe("2026-05-20");
  });

  it.each([400, 401, 403, 404, 429])("HTTP %i is charged:no", async (status) => {
    const { impl } = fakeFetch(() => json({ error: { status: "X", message: PROMPT } }, status));
    expect(await geminiInteract(interactOpts(impl))).toMatchObject({ ok: false, charged: "no", httpStatus: status });
  });

  it.each([
    ["HTTP 500", () => json({}, 500), "provider_error"],
    ["incomplete", () => json(answer("incomplete", "half")), "incomplete"],
    ["failed", () => json(answer("failed", null)), "job_failed"],
    ["no output", () => json(answer("completed", null)), "no_output"],
    ["unreadable body", () => new Response("<html>", { status: 200 }), "bad_body"],
  ] as const)("%s is charged:maybe", async (_label, route, code) => {
    const { impl } = fakeFetch(route);
    expect(await geminiInteract(interactOpts(impl))).toMatchObject({ ok: false, charged: "maybe", code });
  });

  it("keeps the usage of an incomplete answer for the settle", async () => {
    const { impl } = fakeFetch(() => json(answer("incomplete", "half")));
    expect(await geminiInteract(interactOpts(impl))).toMatchObject({ code: "incomplete", usage: { inputTokens: 100 } });
  });

  it("a timeout and a network error are charged:maybe", async () => {
    const hang: GeminiFetch = (_u, init) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    expect(await geminiInteract({ ...interactOpts(hang), timeoutMs: 20 })).toMatchObject({ ok: false, charged: "maybe", code: "provider_timeout" });
    // A fetch that ignores its signal and never settles still ends at the budget, with one call.
    let deafCalls = 0;
    const deaf: GeminiFetch = () => {
      deafCalls += 1;
      return new Promise<Response>(() => undefined);
    };
    expect(await geminiInteract({ ...interactOpts(deaf), timeoutMs: 20 })).toMatchObject({ ok: false, charged: "maybe", code: "provider_timeout" });
    expect(deafCalls).toBe(1);
    const broken: GeminiFetch = async () => {
      throw new TypeError(`connect ECONNREFUSED ${KEY}`);
    };
    expect(await geminiInteract(interactOpts(broken))).toMatchObject({ ok: false, charged: "maybe", code: "provider_unknown" });
  });

  it("refuses a bad model or output limit before any call", async () => {
    const { impl, calls } = fakeFetch(() => json({}));
    await errorOf(geminiInteract({ ...interactOpts(impl), model: "../x" }));
    await errorOf(geminiInteract({ ...interactOpts(impl), maxOutputTokens: 0 }));
    expect(calls).toHaveLength(0);
  });
});

describe("background interactions", () => {
  it("start sends background:true with store:true and returns the id", async () => {
    const { impl, calls } = fakeFetch(() => json({ id: "int-42", status: "in_progress" }));
    expect(await geminiStartBackground(interactOpts(impl))).toMatchObject({ ok: true, id: "int-42" });
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ background: true, store: true });
  });

  it("start without an id, or failed at once, is charged:maybe; 429 is charged:no", async () => {
    expect(await geminiStartBackground(interactOpts(fakeFetch(() => json({ status: "in_progress" })).impl))).toMatchObject({ ok: false, charged: "maybe", code: "bad_body" });
    expect(await geminiStartBackground(interactOpts(fakeFetch(() => json({ id: "x", status: "failed" })).impl))).toMatchObject({ ok: false, charged: "maybe", code: "job_failed" });
    expect(await geminiStartBackground(interactOpts(fakeFetch(() => json({}, 429)).impl))).toMatchObject({ ok: false, charged: "no" });
  });

  it("read maps running, done and failed as Studio's backgroundState", async () => {
    const read = (body: unknown) => geminiReadBackground({ apiKey: KEY, fetchImpl: fakeFetch(() => json(body)).impl }, "int-42");
    expect(await read({ status: "in_progress" })).toEqual({ state: "running" });
    expect(await read(answer("completed", OUTPUT))).toEqual({ state: "done", text: OUTPUT, usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 5 } });
    expect(await read(answer("completed", null))).toMatchObject({ state: "failed", charged: "maybe", code: "no_output" });
    expect(await read(answer("incomplete", "half"))).toMatchObject({ state: "failed", charged: "maybe", code: "incomplete" });
    expect(await read({ status: "cancelled" })).toMatchObject({ state: "failed", charged: "maybe", code: "job_failed", message: expect.stringContaining("cancelled") });
    expect(geminiBackgroundState({ status: OUTPUT })).toMatchObject({ state: "failed", message: expect.stringContaining("unknown status") });
  });

  it("a failed read throws (state unknown), with the status only", async () => {
    const error = await errorOf(geminiReadBackground({ apiKey: KEY, fetchImpl: fakeFetch(() => json({ error: { message: OUTPUT } }, 500)).impl }, "int-42"));
    expect(error.httpStatus).toBe(500);
    await errorOf(geminiReadBackground({ apiKey: KEY, fetchImpl: fakeFetch(() => json({})).impl }, "../../x"));
  });

  it.each([200, 403, 404])("delete-interaction %i means gone", async (status) => {
    const { impl, calls } = fakeFetch(() => new Response(null, { status }));
    expect(await geminiDeleteInteraction({ apiKey: KEY, fetchImpl: impl }, "int-42")).toEqual({ gone: true, httpStatus: status });
    expect(calls[0]).toMatchObject({ url: "https://generativelanguage.googleapis.com/v1beta/interactions/int-42", init: { method: "DELETE", redirect: "error" } });
  });

  it("delete-interaction never throws", async () => {
    const throwing: GeminiFetch = async () => {
      throw new Error(KEY);
    };
    expect(await geminiDeleteInteraction({ apiKey: KEY, fetchImpl: throwing, log }, "int-42")).toEqual({ gone: false, httpStatus: null });
    expect(await geminiDeleteInteraction({ apiKey: KEY, fetchImpl: fakeFetch(() => json({}, 500)).impl, log }, "int-42")).toEqual({ gone: false, httpStatus: 500 });
  });
});

function memoryState(opts: { getThrows?: boolean; setThrows?: boolean } = {}) {
  const map = new Map<string, unknown>();
  const k = (key: { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string }) => `${key.scopeKind}|${key.scopeId ?? ""}|${key.namespace}|${key.stateKey}`;
  return {
    map,
    state: {
      get: async (key: Parameters<typeof k>[0]) => {
        if (opts.getThrows) throw new Error("state down");
        return map.get(k(key)) ?? null;
      },
      set: async (key: Parameters<typeof k>[0], value: unknown) => {
        if (opts.setThrows) throw new Error("state down");
        map.set(k(key), value);
      },
      delete: async () => undefined,
    },
  } as unknown as { map: Map<string, unknown>; state: import("@paperclipai/plugin-sdk").PluginContext["state"] };
}

describe("paidTierCanary", () => {
  it("is true on HTTP 200 (also when the 1-token answer is incomplete) and cached for 1 h", async () => {
    const ctx = memoryState();
    const { impl, calls } = fakeFetch(() => json({ status: "incomplete" }));
    const c = clock();
    expect(await paidTierCanary(ctx, KEY, { fetchImpl: impl, now: c.now })).toBe(true);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ model: "gemini-4-neon", store: false, generation_config: { max_output_tokens: 1 } });
    expect(calls[0].init.redirect).toBe("error");
    c.advance(GEMINI_CANARY_TTL_MS - 1);
    expect(await paidTierCanary(ctx, KEY, { fetchImpl: impl, now: c.now })).toBe(true);
    expect(calls).toHaveLength(1);
    c.advance(1);
    expect(await paidTierCanary(ctx, KEY, { fetchImpl: impl, now: c.now })).toBe(true);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify([...ctx.map.keys()])).not.toContain(KEY);
  });

  it("caches per key", async () => {
    const ctx = memoryState();
    const { impl, calls } = fakeFetch(() => json({}));
    await paidTierCanary(ctx, KEY, { fetchImpl: impl });
    await paidTierCanary(ctx, "another-key", { fetchImpl: impl });
    expect(calls).toHaveLength(2);
  });

  it.each([201, 400, 403, 429, 500])("fails closed on HTTP %i", async (status) => {
    expect(await paidTierCanary(memoryState(), KEY, { fetchImpl: fakeFetch(() => json({}, status)).impl, log })).toBe(false);
  });

  it("fails closed on a throw, an empty key and an unreadable cache (no call then)", async () => {
    const throwing: GeminiFetch = async () => {
      throw new Error(KEY);
    };
    expect(await paidTierCanary(memoryState(), KEY, { fetchImpl: throwing, log })).toBe(false);
    const { impl, calls } = fakeFetch(() => json({}));
    expect(await paidTierCanary(memoryState(), "", { fetchImpl: impl })).toBe(false);
    expect(await paidTierCanary(memoryState({ getThrows: true }), KEY, { fetchImpl: impl, log })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("a failed save still answers from the call", async () => {
    expect(await paidTierCanary(memoryState({ setThrows: true }), KEY, { fetchImpl: fakeFetch(() => json({})).impl })).toBe(true);
  });
});

describe("part builders", () => {
  it("documentPart maps pages, layers and resolution to processing.page_options", () => {
    expect(documentPart(URI, "application/pdf", { layers: ["page_text"] })).toEqual({
      type: "document",
      uri: URI,
      mime_type: "application/pdf",
      processing: { type: "static", page_options: { content_layers: ["page_text"] } },
    });
    expect(documentPart(URI, "application/pdf", { startPage: 3, endPage: 3, layers: ["page_image"], resolution: "high" })).toEqual({
      type: "document",
      uri: URI,
      mime_type: "application/pdf",
      resolution: "high",
      processing: { type: "static", page_options: { start_page: 3, end_page: 3, content_layers: ["page_image"] } },
    });
    expect(documentPart(URI, "application/pdf")).toEqual({ type: "document", uri: URI, mime_type: "application/pdf" });
    expect(() => documentPart(URI, "application/pdf", { startPage: 0 })).toThrow(GeminiFilesError);
    expect(() => documentPart(URI, "application/pdf", { startPage: 4, endPage: 2 })).toThrow(GeminiFilesError);
  });

  it("audioPart", () => {
    expect(audioPart(URI, "audio/wav")).toEqual({ type: "audio", uri: URI, mime_type: "audio/wav" });
  });
});

describe("no secrets in logs", () => {
  it("no key, query, prompt, file name, uri or output text in any log line written above", () => {
    expect(leaks.length).toBeGreaterThan(5);
    for (const line of leaks) assertClean(line);
    for (const line of leaks) expect(line).not.toContain(URI);
  });
});
