/**
 * Deploy order (W2-14, PAR-21568, 17.12 item 5): Prospecting 0.23.0 goes first, so Campaigns 0.50.x reads its snapshot for
 * a while. The real 0.50.x code (from git) is given the real new snapshot: it must ignore `accepted` and `awaiting`, and
 * its stored approval must still match on the next read.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NAMESPACE as NS } from "../src/namespace.js";
import { trancheSnapshot } from "../src/tranche.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

/** Commits of Campaigns 0.50.0 (#1833) and 0.50.2 (#1875). CI checks out the full history (fetch-depth 0). */
const OLD = [["0.50.0", "8dd8f505d6"], ["0.50.2", "062e2d47f2"]] as const;
const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(PLUGIN_ROOT, "../../..");
const CO = "co-1";
const available = await embeddedAvailable();
// Inside the plugin (so bare imports resolve to its node_modules); `tmp-*` is git-ignored.
const oldDir = join(PLUGIN_ROOT, `tmp-campaigns050-${randomUUID().slice(0, 8)}`);
let pg: PgHarness;

interface OldReading { icp: { criteriaHash: string }; tranche: Record<string, unknown> & { count: number; hash: string } }
interface OldCampaigns {
  parseReading(value: unknown, icpId?: string): OldReading | null;
  snapshotOf(reading: OldReading, crmAudienceHash: string): OldReading;
  trancheChange(stored: OldReading, now: OldReading): string | null;
  trancheApprovalLines(s: OldReading): string[];
}

async function loadOld(version: string, commit: string): Promise<OldCampaigns> {
  const prefix = "packages/plugins/plugin-campaigns/src/";
  const git = (...args: string[]) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" });
  expect(git("show", `${commit}:${prefix}namespace.ts`)).toContain(`PLUGIN_VERSION = "${version}"`);
  for (const file of git("ls-tree", "-r", "--name-only", commit, prefix).split("\n").filter((f) => f && !f.startsWith(`${prefix}ui/`))) {
    const target = join(oldDir, version, file.slice(prefix.length));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, git("show", `${commit}:${file}`));
  }
  return (await import(/* @vite-ignore */ pathToFileURL(join(oldDir, version, "tranche-approval.ts")).href)) as OldCampaigns;
}

beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => {
  rmSync(oldDir, { recursive: true, force: true });
  if (available) await pg?.stop();
});

describe.skipIf(!available)("Campaigns 0.50.x with the new snapshot", () => {
  it.each(OLD)("%s ignores accepted and awaiting; count and hash are the verified rows", async (version, commit) => {
    await pg.reset();
    await pg.client.query(`INSERT INTO ${NS}.icps (id, company_id, name, created_by, markets) VALUES ('icp-1', $1, 'Pilot', 'u', '["GB"]'::jsonb)`, [CO]);
    for (const [id, state] of [["a", "verified"], ["b", "pending"]] as const) {
      await pg.client.query(
        `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, email, org_domain, country, entity_type, basis_proposed, status, email_status, email_outcome)
         VALUES ($1, $2, 'icp-1', 'Person', $3, 'smile.test', 'GB', 'company', 'legitimate_interest', 'accepted', $4, $5)`,
        [id, CO, `${id}@smile.test`, state === "verified" ? "verified" : "unknown", state],
      );
    }
    const old = await loadOld(version, commit);
    // Over the route it travels as JSON.
    const wire = async () => JSON.parse(JSON.stringify(await trancheSnapshot(pg.ctx, CO, "icp-1"))) as { tranche: Record<string, unknown> };
    const sent = await wire();
    expect(sent.tranche).toMatchObject({ count: 1, accepted: 2, awaiting: 1 });
    const read = old.parseReading(sent, "icp-1")!;
    expect(read.tranche).toMatchObject({ count: 1, hash: sent.tranche.hash });
    expect(read.tranche).not.toHaveProperty("accepted");
    expect(read.tranche).not.toHaveProperty("awaiting");
    const stored = old.snapshotOf(read, "1".repeat(64));
    expect(old.trancheApprovalLines(stored).join("\n")).toContain("**Tranche:** 1 accepted lead.");
    expect(old.trancheChange(stored, old.parseReading(await wire(), "icp-1")!)).toBeNull();
  }, 60_000); // about 50 git reads per version: over 5 s on a busy server
});
