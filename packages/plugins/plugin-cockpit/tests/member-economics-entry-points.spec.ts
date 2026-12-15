/**
 * PAR-16729: member economics reaches the owner's Member Economics page only. The Cockpit load,
 * the brief, the owner digest and the Cockpit agent tools carry no member-economics field.
 * Holds by construction today (register.ts registers the data key on its own); this pins it.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const read = (f: string) => readFileSync(join(SRC, f), "utf8");

// Imports of the economics modules, and the cost-per-member field names, are the only ways in.
const FORBIDDEN = /member-economics|memberEconomics|economics-model|costsByUser|CostsByUser|totalBilledCents|billedUsd|billedZar|externalByBiller|notionalCents|shareOfBilledPct|originatedZar|byUserProject|byProject|byCompany|linksPending|usageSplit/;

const ENTRY_POINTS = readdirSync(SRC).filter((f) => /^(brief|digest|digest-model|agent-tools|agent-read-tools|tools|acceptance-tools|eval-tools|growth-tools|ops-tools)\.ts$/.test(f));

describe("member economics stays off every other entry point", () => {
  it("covers the brief, the owner digest and the agent tool files", () => {
    for (const f of ["brief.ts", "digest.ts", "agent-tools.ts", "agent-read-tools.ts", "tools.ts"]) expect(ENTRY_POINTS).toContain(f);
  });
  for (const f of ENTRY_POINTS) {
    it(`${f} has no member-economics field or import`, () => {
      expect(read(f)).not.toMatch(FORBIDDEN);
    });
  }
  it("cockpit.load handler has no member-economics field or import", () => {
    const reg = read("register.ts");
    const start = reg.indexOf('guard.action("cockpit.load"');
    const end = reg.indexOf('guard.action("cockpit.save-team"');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(reg.slice(start, end)).not.toMatch(FORBIDDEN);
  });
  it("only member-economics.ts reads costs.byUser or byUserProject anywhere in src/", () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(files.length).toBeGreaterThan(20);
    const hits = files.filter((f) => /costs\.byUser/.test(read(f)));
    expect(hits).toEqual(["member-economics.ts"]);
  });
  it("only the owner-checked data key registers member economics in register.ts", () => {
    const reg = read("register.ts");
    const uses = reg.split("\n").filter((l) => /memberEconomics|MEMBER_ECONOMICS_KEY/.test(l) && !l.startsWith("import"));
    expect(uses.length).toBe(2);
    expect(reg).toContain("memberEconomicsData(ctx, companyId, context?.actor");
  });
});
