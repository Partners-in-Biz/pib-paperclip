/**
 * The one way the worker talks to `pib-live-gateway`: plain Node `fetch` to 127.0.0.1:41901.
 *
 * Decision (T0, PAR-21268; recorded in the README as a stop-first item): `ctx.http` blocks private and reserved
 * IPs (`server/src/services/plugin-host-services.ts`), so it cannot reach a loopback gateway. Plugin workers are
 * plain Node children with no `--permission` flags, so `fetch` to loopback works. Same uid is the stated boundary.
 * Breaks if `paperclip.service` gets `IPAddressDeny` or workers get `--permission`.
 *
 * The helper takes a path only and refuses anything that would leave the gateway origin.
 */
import { GATEWAY_ADMIN_ORIGIN } from "./namespace.js";

export type GatewayFetch = (path: string, init?: RequestInit) => Promise<Response>;

export function gatewayUrl(path: string): URL {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    throw new Error("Gateway paths start with a single slash");
  }
  const url = new URL(path, GATEWAY_ADMIN_ORIGIN);
  if (url.origin !== GATEWAY_ADMIN_ORIGIN) throw new Error("Gateway path leaves the loopback origin");
  return url;
}

export function gatewayFetch(fetchImpl: typeof fetch = fetch): GatewayFetch {
  return (path, init) => fetchImpl(gatewayUrl(path), { ...init, redirect: "error", signal: init?.signal ?? AbortSignal.timeout(5000) });
}
