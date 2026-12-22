/**
 * Starts an embedded Postgres for a plugin test, trying again when it does not come up (PAR-22817). `freePort()` releases
 * the port long before Postgres binds it, so another process can take it in between, and `start()` then rejects with
 * no value. Every attempt gets a new port and a new data folder; the last failure shows what Postgres logged.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "./free-port.js";

export const START_ATTEMPTS = 3;
const LOG_LINES = 40;
// Postgres listens on every address of `localhost` and starts when only one of them is free. `freePort()` picks on
// 127.0.0.1 and some specs connect there, so a port taken on that address must fail the start.
const LOOPBACK = { postgresFlags: ["-c", "listen_addresses=127.0.0.1"] };

interface Cluster {
  initialise: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export async function startEmbeddedPg<C extends Cluster>(
  Postgres: new (options: Record<string, unknown>) => C,
  dirPrefix: string,
  { pickPort = freePort, ...options }: { pickPort?: () => Promise<number>; initdbFlags?: string[] } = {},
): Promise<{ pg: C; port: number; dir: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await pickPort();
    const dir = mkdtempSync(join(tmpdir(), dirPrefix));
    const log: string[] = [];
    const keep = (message: unknown) => {
      log.push(...String(message).split("\n").filter(Boolean));
      log.splice(0, log.length - LOG_LINES);
    };
    const pg = new Postgres({ ...options, ...LOOPBACK, databaseDir: dir, user: "t", password: "t", port, persistent: false, onLog: keep, onError: keep });
    try {
      await pg.initialise();
      await pg.start();
      return { pg, port, dir };
    } catch (reason) {
      // The library keeps the handle of the process that exited, and its stop() (also run when node exits) would wait
      // for an exit that has already happened.
      (pg as { process?: unknown }).process = undefined;
      rmSync(dir, { recursive: true, force: true });
      if (attempt === START_ATTEMPTS) {
        throw new Error(
          `embedded Postgres did not start in ${START_ATTEMPTS} attempts (last port ${port}): ${String(reason ?? "the process exited before it was ready")}\n${log.join("\n")}`,
        );
      }
    }
  }
}
