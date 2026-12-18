/**
 * The csv source: a person (or an agent that was handed a file) passes CSV text. No network, no cost. Every cell is
 * untrusted text; `normalize.ts` cleans it. The header row names the columns (any order, case and `_`/space/`-` ignored):
 * email, name, title, org, domain, size, industry, country, entity_type, email_status, url (the provenance URL, required
 * per row: where the person was found). A column named consent, basis or lawful_basis is read by nothing (B4).
 */
import type { CandidateInput, IcpQuery, SourceAdapter } from "./types.js";

export const CSV_MAX_BYTES = 2_000_000;
export class CsvError extends Error {}

const ALIASES: Record<string, keyof CandidateInput | "url"> = {
  email: "email", emailaddress: "email", name: "personName", personname: "personName", fullname: "personName", title: "title", jobtitle: "title", role: "title",
  org: "orgName", orgname: "orgName", company: "orgName", companyname: "orgName", domain: "orgDomain", orgdomain: "orgDomain", website: "orgDomain",
  size: "orgSize", orgsize: "orgSize", industry: "industry", country: "country", entitytype: "entityType", emailstatus: "emailStatus",
  url: "url", sourceurl: "url", source: "url", provenanceurl: "url",
};

/** RFC 4180: quoted cells may hold commas, quotes ("") and line breaks. Throws CsvError on an unclosed quote. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (quoted) throw new CsvError("the CSV has a quote that never closes");
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

export function createCsvAdapter(csv: unknown, now: () => Date = () => new Date()): SourceAdapter {
  return {
    key: "csv",
    async find(_query: IcpQuery, limit: number): Promise<CandidateInput[]> {
      if (typeof csv !== "string" || !csv.trim()) throw new CsvError("csv is required: pass the CSV text");
      if (Buffer.byteLength(csv) > CSV_MAX_BYTES) throw new CsvError(`the CSV is larger than ${CSV_MAX_BYTES} bytes`);
      const [header, ...body] = parseCsv(csv);
      if (!header) throw new CsvError("the CSV has no header row");
      const columns = header.map((h) => ALIASES[h.toLowerCase().replace(/[\s_-]+/g, "")]);
      if (!columns.includes("email")) throw new CsvError("the CSV needs an email column");
      const at = now().toISOString();
      return body.slice(0, Math.max(0, limit)).map((cells) => {
        const v: Record<string, string> = {};
        columns.forEach((key, idx) => {
          if (key && v[key] === undefined) v[key] = cells[idx] ?? "";
        });
        return {
          personName: v.personName ?? null, title: v.title ?? null, email: v.email ?? "", emailStatus: (v.emailStatus ?? "unknown") as CandidateInput["emailStatus"],
          orgName: v.orgName ?? null, orgDomain: v.orgDomain ?? null, orgSize: v.orgSize ?? null, industry: v.industry ?? null, country: v.country ?? null,
          entityType: (v.entityType ?? "unknown") as CandidateInput["entityType"],
          provenance: { adapter: "csv" as const, url: v.url || null, retrievedAt: at },
        };
      });
    },
  };
}
