/**
 * The monthly cost report job (PAR-21588, PAR-21483 T2b) on a real Postgres: one issue per company-month with no
 * project, a rerun updates it, the CSV goes to Drive under a name the CRM accepts. CI sets COCKPIT_REQUIRE_PG.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NAME_PATTERN } from "../../plugin-crm/src/drive/save.js";
import { ORIGIN, ORIGIN_ID } from "../src/constants.js";
import { costCsvName, runCostReport } from "../src/cost-report-job.js";
import { saveTeam } from "../src/roles.js";
import { COMPANY, embeddedAvailable } from "./helpers/pg.js";
import { startWorlds, type Hybrid } from "./helpers/hybrid.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;

describe("CI runs this file", () => {
  it.runIf(Boolean(process.env.COCKPIT_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));
});

const A = COMPANY;
const OP = "aaaaaaaa-0000-4000-8000-0000000000a1";
const JOB_NOW = "2026-12-01T05:00:00.000Z";

describe("CSV name", () => {
  it("passes the CRM NAME_PATTERN", () => {
    const name = costCsvName(new Date(JOB_NOW), "2026-11");
    expect(name).toBe("2026-12-01 Project cost report 2026-11 v1.csv");
    expect(NAME_PATTERN.test(name)).toBe(true);
  });
});

d("monthly cost report job (Postgres)", () => {
  let worlds: Awaited<ReturnType<typeof startWorlds>>;
  beforeAll(async () => {
    worlds = await startWorlds();
  }, 120_000);
  afterAll(async () => {
    await worlds?.stop();
  });

  async function make(): Promise<Hybrid> {
    const w = await worlds.make({ savedConfigs: { [A]: { credentialChecks: { github: "tok" } } }, prefixes: { [A]: "PAR" }, agents: [{ id: OP, companyId: A, name: "Olive", status: "active", role: "general" }] }, JOB_NOW);
    await saveTeam(w.env, A, { operatorAgentId: OP }, "user-owner");
    // The CRM answers every save request.
    const emit = w.ctx.events.emit.bind(w.ctx.events);
    (w.ctx.events as { emit: unknown }).emit = async (name: string, companyId: string, payload: { requestId?: string }) => {
      await emit(name, companyId, payload);
      if (name === "drive.save-requested") await w.fire("plugin.partnersinbiz.crm.drive.file.saved", { companyId, payload: { requestId: payload.requestId, driveFileId: "f1", url: "https://drive.example/f1" } } as never);
    };
    return w;
  }
  const reports = (w: Hybrid) => [...w.issues.values()].filter((i) => i.originKind === ORIGIN.costMonth);

  it("opens one issue per company-month with no project, saves the CSV, and a rerun updates it", async () => {
    const w = await make();
    await w.jobs.get("cost-report-month")!();
    expect(reports(w)).toHaveLength(1);
    const [issue] = reports(w);
    expect(issue).toMatchObject({ title: "Project cost report 2026-11", assigneeAgentId: OP, originId: `${ORIGIN_ID.costMonth}${A}:2026-11` });
    expect(issue!.projectId ?? null).toBeNull();
    expect(issue!.description).toContain("CSV on Drive: https://drive.example/f1");
    const saves = w.emitted.filter((e) => e.name === "drive.save-requested");
    expect(saves).toHaveLength(1);
    expect(saves[0]!.payload).toMatchObject({ kind: "company", name: "2026-12-01 Project cost report 2026-11 v1.csv", mimeType: "text/csv" });
    expect(NAME_PATTERN.test((saves[0]!.payload as { name: string }).name)).toBe(true);

    await w.jobs.get("cost-report-month")!();
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]!.id).toBe(issue!.id);
  });

  it("still opens the issue when Drive never answers, and says the CSV was not saved", async () => {
    const w = await make();
    (w.ctx.events as { emit: unknown }).emit = async () => undefined; // no ack
    const out = await runCostReport(w.env, A, OP, "2026-11", 50);
    expect(out.action).toBe("opened");
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]!.description).toContain("CSV not saved to Drive");
  });
});
