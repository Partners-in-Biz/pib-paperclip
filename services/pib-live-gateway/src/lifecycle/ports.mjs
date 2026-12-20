// Child ports come from the gateway's own range 41000-41899, apart from core's allocator
// (42000-42999, HMR +10000). A port is free when no registry entry holds it, no start in
// flight reserved it, and a loopback bind succeeds. This module only listens; it never
// connects anywhere.

import { createServer } from "node:net";

export const CHILD_PORT_MIN = 41000;
export const CHILD_PORT_MAX = 41899;

/** True when 127.0.0.1:<port> can be bound right now. */
export function canBind(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** Lowest free port in the range, or null. `taken` is a Set of ports already held. */
export async function allocatePort({ taken, probe = canBind, min = CHILD_PORT_MIN, max = CHILD_PORT_MAX }) {
  for (let p = min; p <= max; p++) {
    if (taken.has(p)) continue;
    if (await probe(p)) return p;
  }
  return null;
}
