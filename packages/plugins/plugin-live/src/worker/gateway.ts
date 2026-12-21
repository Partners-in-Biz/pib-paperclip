/**
 * The gateway admin API as the worker uses it (`services/pib-live-gateway/src/admin.mjs`), over `gatewayFetch`
 * (loopback only; see src/loopback.ts). Every call answers `{ ok, status, body }`; nothing throws on an HTTP error.
 * A network error or timeout answers `{ ok: false, status: 0 }`.
 */
import type { GatewayFetch } from "../loopback.js";

export interface GatewayAnswer<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  body: T & { error?: string; message?: string };
}

export interface GatewayPreview {
  id: string;
  issueId: string;
  companyId: string;
  status: string;
}

/** Gateway statuses a token may open (`ACTIVE_STATUSES` in registry.mjs). */
export const ACTIVE_STATUSES = new Set(["registered", "running"]);

export interface StartProfile {
  name: string;
  command: string[];
  cwd: string;
  env: Record<string, string>;
  nodeEnv?: string;
  limits?: { memoryMax?: number; pidsMax?: number };
}

export function createGatewayClient(fetchGateway: GatewayFetch) {
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<GatewayAnswer<T>> {
    try {
      const res = await fetchGateway(path, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let parsed: unknown = {};
      try {
        parsed = await res.json();
      } catch {
        parsed = {};
      }
      return { ok: res.ok, status: res.status, body: (parsed && typeof parsed === "object" ? parsed : {}) as GatewayAnswer<T>["body"] };
    } catch (err) {
      return { ok: false, status: 0, body: { error: "gateway_unreachable", message: err instanceof Error ? err.message : String(err) } as GatewayAnswer<T>["body"] };
    }
  }
  const id = (previewId: string) => encodeURIComponent(previewId);
  /** One frame's PNG bytes, or null when the gateway has none (404, unreachable, not an image). */
  async function frameBytes(previewId: string, name: string): Promise<Buffer | null> {
    try {
      const res = await fetchGateway(`/previews/${id(previewId)}/frames/${encodeURIComponent(name)}`);
      if (!res.ok || !String(res.headers.get("content-type") ?? "").startsWith("image/png")) return null;
      return Buffer.from(await res.arrayBuffer());
    } catch {
      return null;
    }
  }
  return {
    register: (input: { issueId: string; companyId: string; profile: string }) =>
      call<{ id: string; host: string; newHost: boolean }>("POST", "/previews", input),
    start: (previewId: string, profile: StartProfile) => call<{ status: string }>("POST", `/previews/${id(previewId)}/start`, { profile }),
    runEnded: (previewId: string) => call("POST", `/previews/${id(previewId)}/run-ended`, {}),
    stop: (previewId: string) => call<{ status: string }>("POST", `/previews/${id(previewId)}/stop`, {}),
    /** Frames on disk (T5 snapshotter). A gateway without the route answers 404, which the caller treats as nothing to purge. */
    purge: (previewId: string) => call("POST", `/previews/${id(previewId)}/purge`, {}),
    frames: (previewId: string) => call<{ frames: Array<{ name: string; at: number; bytes: number }> }>("GET", `/previews/${id(previewId)}/frames`),
    frameBytes,
    list: () => call<{ previews: GatewayPreview[] }>("GET", "/previews"),
  };
}

export type GatewayClient = ReturnType<typeof createGatewayClient>;
