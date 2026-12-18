/**
 * The mock source: deterministic rows for tests and canary companies. Every address is on the reserved `.test` top-level
 * domain (RFC 2606), so nothing built on it can reach a real inbox. No network, no cost.
 */
import { createHash } from "node:crypto";
import type { CandidateInput, IcpQuery, SourceAdapter } from "./types.js";

export const MOCK_MAX_ROWS = 500;
const FIRST = ["Ann", "Ben", "Cara", "Dev", "Eli", "Fay", "Gus", "Hana", "Ivo", "Jo"];
const TITLES = ["Founder", "Managing Director", "Head of Marketing", "Operations Manager", "Owner"];
const SIZES = ["1-10", "11-50", "51-200"];
const COUNTRY = /^[A-Z]{2}$/;

export function createMockAdapter(now: () => Date = () => new Date()): SourceAdapter {
  return {
    key: "mock",
    async find(query: IcpQuery, limit: number): Promise<CandidateInput[]> {
      const count = Math.max(0, Math.min(Math.floor(limit), MOCK_MAX_ROWS));
      const markets = query.markets.filter((m) => COUNTRY.test(m));
      const industry = query.keywords[0]?.slice(0, 80) ?? null;
      const seed = createHash("sha256").update(query.icpId).digest("hex").slice(0, 6);
      const at = now().toISOString();
      return Array.from({ length: count }, (_, i) => {
        const org = `mock-${seed}-${i + 1}`;
        const first = FIRST[i % FIRST.length]!;
        return {
          personName: `${first} Mock`,
          title: TITLES[i % TITLES.length]!,
          email: `${first.toLowerCase()}@${org}.test`,
          emailStatus: i % 7 === 0 ? "catch_all" : "verified",
          orgName: `Mock Org ${i + 1}`,
          orgDomain: `${org}.test`,
          orgSize: SIZES[i % SIZES.length]!,
          industry,
          country: markets.length ? markets[i % markets.length]! : null,
          entityType: i % 5 === 4 ? "sole_trader" : "company",
          provenance: { adapter: "mock", url: `https://${org}.test/`, retrievedAt: at },
        };
      });
    },
  };
}
