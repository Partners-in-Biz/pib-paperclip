/**
 * Growth Partners (PAR-19347 T1, migration 027) on a real Postgres: growth-partner-set (moves, cap warning, level-only,
 * no-op, exit and re-entry, delivery_since) and the GET /growth-partners body over the real joins (growth_partners,
 * companies/contacts, client_projects, client_reports, care_approvals), hiding a deleted client. CI sets CRM_REQUIRE_PG
 * (pib-plugins-ci.yml), so this file fails there instead of skipping when embedded Postgres is missing.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { insertAccount, insertContact } from "../src/db.js";
import { createAccount, createContact, type Viewer } from "../src/domain.js";
import { growthPartnerList, growthPartnerSet, growthPartnersSnapshot } from "../src/growth-partners-store.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const CO = "co-gp";
const viewer: Viewer = { companyId: CO, userId: "u1", agentId: null, role: "owner" };
const available = await embeddedAvailable();
const NOW = new Date("2026-12-14T08:00:00Z"); // period 2026-11, due 2026-12-03T22:00Z

describe("embedded Postgres for the Growth Partner spec", () => {
  it.runIf(Boolean(process.env.CRM_REQUIRE_PG))("is installed when CI requires it", () => expect(available).toBe(true));
});

describe.skipIf(!available)("Growth Partners on Postgres", () => {
  let pg: PgHarness;
  let ctx: PluginContext;
  let clients: string[];
  let contactRef: string;
  beforeAll(async () => {
    pg = await startPg();
  }, 120_000);
  afterAll(async () => {
    await pg?.stop();
  });
  beforeEach(async () => {
    await pg.reset();
    ctx = pg.ctx;
    const accounts = ["Acme", "Beta", "Cobalt", "Delta", "Echo"].map((name) => createAccount({ companyId: CO, name }));
    for (const account of accounts) await insertAccount(ctx, account);
    clients = accounts.map((a) => `company:${a.id}`);
    const person = createContact({ companyId: CO, name: "Freya Solo" });
    await insertContact(ctx, person);
    contactRef = `contact:${person.id}`;
  });

  const set = (client: string, extra: Record<string, unknown>) => growthPartnerSet(ctx, viewer, { client, ...extra });
  const events = async (client?: string) => {
    const rows = (await pg.client.query(`SELECT client_ref, from_stage, to_stage, kind, reason, actor FROM ${NAMESPACE}.growth_partner_stage_events ORDER BY at, id`)).rows as Array<{ client_ref: string; from_stage: number | null; to_stage: number | null; kind: string; reason: string | null; actor: string | null }>;
    return client ? rows.filter((r) => r.client_ref === client.split(":")[1]) : rows;
  };

  it("migration 027 applies twice without harm", async () => {
    const sql = readFileSync(new URL("../migrations/027_crm.sql", import.meta.url), "utf8");
    await expect(pg.client.query(sql)).resolves.toBeDefined();
  });

  it("refuses an unknown client and a level-only call for a client not on the programme", async () => {
    await expect(set("company:nope", { stage: 1 })).rejects.toThrow(/not found/);
    await expect(set(clients[0]!, { level: "A" })).rejects.toThrow(/not a Growth Partner yet/);
    await expect(set(clients[0]!, { stage: 10 })).rejects.toThrow(/stage must be/);
    await expect(set(clients[0]!, { stage: 3, exit: true })).rejects.toThrow(/not both/);
    expect(await events()).toEqual([]);
  });

  it("counts stage 6 against the cap: green, amber, then a saved move with a warning at the 4th; stage 5 is queued, not counted", async () => {
    const answers = [];
    for (const client of clients.slice(0, 4)) answers.push(await set(client, { stage: 6 }));
    expect(answers.map((a) => [a.onboardingCount, a.capState, "warning" in a])).toEqual([
      [1, "green", false],
      [2, "green", false],
      [3, "amber", false],
      [4, "red", true],
    ]);
    expect(answers[3]).toMatchObject({ stage: 6, stageName: "Onboarding", changed: true, event: "stage" });
    expect((answers[3] as { warning: string }).warning).toMatch(/4 partners are now in Onboarding; the cap is 3/);
    await set(clients[4]!, { stage: 5 });
    const snap = await growthPartnersSnapshot(ctx, CO, { now: NOW });
    expect([snap.onboardingCount, snap.queuedCount, snap.capState, snap.cap]).toEqual([4, 1, "red", 3]);
    // Moving one out of 6 brings it back to amber; the next move into 6 warns again only when it makes 4+.
    await set(clients[0]!, { stage: 7 });
    expect((await set(clients[4]!, { stage: 6 })).warning).toMatch(/4 partners/);
  });

  it("level-only and same-stage-new-level change the level without an event; the same stage and level again writes nothing", async () => {
    const first = await set(clients[0]!, { stage: 2, level: "B" });
    expect(await events(clients[0])).toHaveLength(1);
    const levelOnly = await set(clients[0]!, { level: "a" });
    expect(levelOnly).toMatchObject({ level: "A", stage: 2, changed: true, event: null, stageSince: first.stageSince });
    const sameStage = await set(clients[0]!, { stage: 2, level: "C" });
    expect(sameStage).toMatchObject({ level: "C", changed: true, event: null, stageSince: first.stageSince });
    const noop = await set(clients[0]!, { stage: 2, level: "C" });
    expect(noop).toMatchObject({ changed: false, event: null });
    const cleared = await set(clients[0]!, { level: "" });
    expect(cleared.level).toBeNull();
    expect(await events(clients[0])).toEqual([{ client_ref: clients[0]!.split(":")[1], from_stage: null, to_stage: 2, kind: "stage", reason: null, actor: "user:u1" }]);
  });

  it("exit leaves the counts and the list; a stage re-enters, clearing the exit; delivery_since is the first move to 7+", async () => {
    await set(clients[0]!, { stage: 6 });
    const moved = await set(clients[0]!, { stage: 7, reason: "day-30 review" });
    expect(moved.deliverySince).not.toBeNull();
    const exited = await set(clients[0]!, { exit: true, reason: "budget cut" });
    expect(exited).toMatchObject({ event: "exit", exitReason: "budget cut", stage: 7 });
    expect(exited.exitedAt).not.toBeNull();
    expect((await set(clients[0]!, { exit: true })).changed).toBe(false);
    let snap = await growthPartnersSnapshot(ctx, CO, { now: NOW });
    expect(snap.partners).toEqual([]);
    snap = await growthPartnersSnapshot(ctx, CO, { now: NOW, includeExited: true });
    expect(snap.partners.map((p) => [p.name, p.exitedAt != null, p.report.status])).toEqual([["Acme", true, "not_applicable"]]);
    expect(snap.onboardingCount).toBe(0);
    const back = await set(clients[0]!, { stage: 8 });
    expect(back).toMatchObject({ exitedAt: null, exitReason: null, event: "stage", deliverySince: moved.deliverySince });
    expect((await events(clients[0])).map((e) => [e.kind, e.from_stage, e.to_stage, e.reason])).toEqual([
      ["stage", null, 6, null],
      ["stage", 6, 7, "day-30 review"],
      ["exit", 7, null, "budget cut"],
      ["stage", 7, 8, null],
    ]);
  });

  it("serves the frozen route body over the real joins and hides a deleted client", async () => {
    const [acme, beta, cobalt, delta] = clients.map((c) => c.split(":")[1]!);
    for (const client of [clients[0]!, clients[1]!, clients[2]!, contactRef]) await set(client, { stage: 8, level: "A" });
    await set(clients[3]!, { stage: 6 });
    // In delivery since October: each owes the November report.
    await pg.client.query(`UPDATE ${NAMESPACE}.growth_partners SET delivery_since = '2026-10-01T00:00:00Z' WHERE stage = 8`);
    await pg.client.query(
      `INSERT INTO ${NAMESPACE}.client_projects (id, company_id, client_kind, client_ref, project_id) VALUES ('cp1', '${CO}', 'company', '${acme}', 'proj-a1'), ('cp2', '${CO}', 'company', '${acme}', 'proj-a2'), ('cp3', '${CO}', 'company', '${delta}', 'proj-d')`,
    );
    // Acme: approved on 2 Dec (on time). Beta: refused (overdue). Cobalt: sent without an approval on 8 Dec (late).
    await pg.client.query(
      `INSERT INTO ${NAMESPACE}.care_approvals (id, company_id, kind, client_kind, client_ref, subject_id, status, decided_at) VALUES
        ('ap-acme', '${CO}', 'client_report', 'company', '${acme}', 'r-acme', 'approved', '2026-12-02T08:00:00Z'),
        ('ap-beta', '${CO}', 'client_report', 'company', '${beta}', 'r-beta', 'refused', '2026-12-01T08:00:00Z')`,
    );
    await pg.client.query(
      `INSERT INTO ${NAMESPACE}.client_reports (id, company_id, client_kind, client_ref, period, status, approval_id, sent_at) VALUES
        ('r-acme', '${CO}', 'company', '${acme}', '2026-11', 'awaiting_approval', 'ap-acme', NULL),
        ('r-beta', '${CO}', 'company', '${beta}', '2026-11', 'built', 'ap-beta', NULL),
        ('r-cobalt', '${CO}', 'company', '${cobalt}', '2026-11', 'sent', NULL, '2026-12-08T09:00:00Z'),
        ('r-old', '${CO}', 'company', '${beta}', '2026-10', 'sent', NULL, '2026-11-02T09:00:00Z')`,
    );

    const snap = await growthPartnersSnapshot(ctx, CO, { now: NOW });
    expect(Object.keys(snap).sort()).toEqual(["cap", "capState", "generatedAt", "onboardingCount", "partners", "queuedCount", "stages"]);
    expect(snap.stages).toHaveLength(10);
    expect(snap.stages[6]).toEqual({ stage: 6, name: "Onboarding" });
    const byName = Object.fromEntries(snap.partners.map((p) => [p.name, p]));
    expect(Object.keys(byName).sort()).toEqual(["Acme", "Beta", "Cobalt", "Delta", "Freya Solo"]);
    expect(Object.keys(byName.Acme!).sort()).toEqual(["clientKind", "clientRef", "deliverySince", "exitedAt", "level", "name", "projectIds", "report", "stage", "stageName", "stageSince"]);
    expect(byName.Acme).toMatchObject({ clientKind: "company", clientRef: acme, level: "A", stage: 8, stageName: "Monthly rhythm", projectIds: ["proj-a1", "proj-a2"] });
    expect(byName.Acme!.report).toEqual({ period: "2026-11", status: "on_time", dueAt: "2026-12-03T22:00:00.000Z", readyAt: "2026-12-02T08:00:00.000Z", readySource: "approval", sentAt: null, workingDaysLate: null });
    expect(byName.Beta!.report).toMatchObject({ status: "overdue", readyAt: null, workingDaysLate: 7 });
    expect(byName.Cobalt!.report).toMatchObject({ status: "late", readySource: "sent", readyAt: "2026-12-08T09:00:00.000Z", sentAt: "2026-12-08T09:00:00.000Z", workingDaysLate: 3 });
    expect(byName["Freya Solo"]).toMatchObject({ clientKind: "contact", projectIds: [], report: { status: "overdue" } });
    expect(byName.Delta).toMatchObject({ stage: 6, projectIds: ["proj-d"], report: { status: "not_applicable", dueAt: null } });
    expect([snap.onboardingCount, snap.capState]).toEqual([1, "green"]);

    // Deleting the CRM company hides its partner row and its count.
    await pg.client.query(`DELETE FROM ${NAMESPACE}.companies WHERE id = '${delta}'`);
    const after = await growthPartnersSnapshot(ctx, CO, { now: NOW, includeExited: true });
    expect(after.partners.map((p) => p.name)).not.toContain("Delta");
    expect(after.onboardingCount).toBe(0);
    // Another workspace sees nothing.
    expect((await growthPartnersSnapshot(ctx, "co-other", { now: NOW })).partners).toEqual([]);
    // The list tool answers with the same shape for the viewer.
    const listed = await growthPartnerList(ctx, viewer, {});
    expect(listed.partners.map((p) => p.name).sort()).toEqual(["Acme", "Beta", "Cobalt", "Freya Solo"]);
  });
});
