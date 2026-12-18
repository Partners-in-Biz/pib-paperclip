/**
 * The agent source: an agent that researched people by hand (browsing, its own tools) hands them over with
 * `add-candidates`. The adapter only reshapes the agent's JSON; it fetches nothing and costs nothing. Each row names the
 * `url` it came from (required, checked in `normalize.ts`). Any `basis`, `consent` or `lawfulBasis` key is ignored (B4).
 */
import type { CandidateInput, IcpQuery, SourceAdapter } from "./types.js";

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function createAgentAdapter(candidates: unknown, now: () => Date = () => new Date()): SourceAdapter {
  return {
    key: "agent",
    async find(_query: IcpQuery, limit: number): Promise<CandidateInput[]> {
      if (!Array.isArray(candidates)) throw new Error("candidates must be a list");
      const at = now().toISOString();
      return candidates.slice(0, Math.max(0, limit)).map((raw): CandidateInput => {
        const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        return {
          personName: text(r.personName ?? r.name), title: text(r.title), email: text(r.email) ?? "",
          emailStatus: (text(r.emailStatus) ?? "unknown") as CandidateInput["emailStatus"],
          orgName: text(r.orgName ?? r.org), orgDomain: text(r.orgDomain ?? r.domain), orgSize: text(r.orgSize ?? r.size), industry: text(r.industry),
          country: text(r.country), entityType: (text(r.entityType) ?? "unknown") as CandidateInput["entityType"],
          provenance: { adapter: "agent", url: text(r.url ?? r.sourceUrl), retrievedAt: at },
        };
      });
    },
  };
}
