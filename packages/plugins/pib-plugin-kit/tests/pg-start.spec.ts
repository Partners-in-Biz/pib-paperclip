import { existsSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { freePort } from "./helpers/free-port.js";
import { START_ATTEMPTS, startEmbeddedPg } from "./helpers/start-pg.js";
import { embeddedAvailable } from "./helpers/pg.js";

const EMBEDDED = fileURLToPath(new URL("../../../db/node_modules/embedded-postgres/dist/index.js", import.meta.url));
const available = await embeddedAvailable(); // false as root (getuid 0): Postgres refuses to start
type Ctor = new (options: Record<string, unknown>) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void> };
const load = async () => ((await import(EMBEDDED)) as { default: Ctor }).default;

const holders: Server[] = [];
/** A port that another process holds on 127.0.0.1, while `::1` stays free. */
async function takenPort(): Promise<number> {
  const port = await freePort();
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  holders.push(server);
  return port;
}
afterAll(() => holders.forEach((server) => server.close()));

describe.skipIf(!available)("startEmbeddedPg", () => {
  it("tries again on a new port and data folder when the first port is taken", async () => {
    const taken = await takenPort();
    const ports: number[] = [];
    const dirs: string[] = [];
    const Postgres = await load();
    class Recorded extends Postgres {
      constructor(options: Record<string, unknown>) {
        super(options);
        dirs.push(options.databaseDir as string);
      }
    }
    const { pg, port, dir } = await startEmbeddedPg(Recorded, "kit-retry-pg-", {
      pickPort: async () => {
        ports.push(ports.length ? await freePort() : taken);
        return ports.at(-1)!;
      },
    });
    try {
      expect(ports).toEqual([taken, port]);
      expect(port).not.toBe(taken);
      expect(dirs).toHaveLength(2);
      expect(dirs[1]).toBe(dir);
      expect(existsSync(dirs[0]!)).toBe(false);
    } finally {
      await pg.stop();
    }
  }, 120_000);

  it("gives up after the last attempt and shows the Postgres log", async () => {
    const taken = await takenPort();
    let picks = 0;
    const started = startEmbeddedPg(await load(), "kit-retry-pg-", { pickPort: async () => (picks++, taken) });
    await expect(started).rejects.toThrow(/did not start in 3 attempts[\s\S]*Address already in use/);
    expect(picks).toBe(START_ATTEMPTS);
  }, 120_000);
});
