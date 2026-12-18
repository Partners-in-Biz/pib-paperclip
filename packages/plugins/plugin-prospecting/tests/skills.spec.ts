import { describe, expect, it } from "vitest";
import { teamRole } from "@partnersinbiz/pib-plugin-kit/team";
import manifest from "../src/manifest.js";
import { PROSPECTING_SKILL, SKILLS } from "../src/skills.js";
import { PROSPECTING_TOOLS } from "../src/tools.js";

describe("pib-prospecting skill (W1-15)", () => {
  const [skill] = SKILLS;
  const md = skill?.markdown ?? "";

  it("is declared by the manifest as pib-prospecting", () => {
    expect(manifest.skills).toBe(SKILLS);
    expect(skill?.skillKey).toBe("prospecting");
    expect(skill?.slug).toBe("pib-prospecting");
    expect(md).toContain("name: pib-prospecting");
  });

  it("names only real tools", () => {
    const own = new Set(PROSPECTING_TOOLS.map((t) => t.name));
    for (const name of ["create-icp", "update-icp", "list-icps", "run-source", "add-candidates", "filter-candidates", "score-candidates", "propose-campaign"]) {
      expect(own.has(name), name).toBe(true);
      expect(md).toContain(`\`${name}\``);
    }
  });

  it("carries the rules the plan asks for", () => {
    expect(PROSPECTING_SKILL).toMatch(/at most 6/);
    expect(PROSPECTING_SKILL).toMatch(/approved\s+\*\*together with the first tranche/);
    expect(PROSPECTING_SKILL).toMatch(/agents never record consent/);
    expect(PROSPECTING_SKILL).toMatch(/Every agent row needs provenance/);
    expect(PROSPECTING_SKILL).toMatch(/\*\*Rhea\*\*/);
    expect(PROSPECTING_SKILL).toMatch(/optional and \*\*off by default\*\*/);
  });

  it("is wired to the Researcher and the Account Manager", () => {
    const key = "plugin/partnersinbiz-prospecting/prospecting";
    expect(teamRole("researcher").extraSkills).toContain(key);
    expect(teamRole("account-manager").extraSkills).toContain(key);
  });
});
