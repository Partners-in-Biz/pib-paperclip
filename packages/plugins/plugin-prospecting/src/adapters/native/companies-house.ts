/**
 * The Companies House connector (W2-08, PAR-21560; plan PAR-21470 17.11 V5b, 17.12 item 1). Pure: it builds the search URL
 * and reads one answer of the advanced company search (`GET /advanced-search/companies`). The queued-run job (`native-runs.ts`)
 * fetches through the polite fetcher and writes what this returns into `org_prospects`.
 *
 * - Company facts only: name, number, status, type, date of creation, SIC codes and the registered office's locality,
 *   region, postcode and country. No person name is read: the advanced search carries no officers, and any other field in
 *   the answer (a hostile one included) is never read. Officers are read again by company number only once a domain is
 *   attached (17.12 item 1).
 * - Every text goes through `cleanText` (S7): control characters out, capped, stored as data and never followed.
 * - The API key is HTTP Basic (the key as user name, no password). It comes from the plugin config as a secret ref only.
 */
import { cleanText } from "../normalize.js";

export const CH_SOURCE_KEY = "native:companies-house";
export const CH_API_BASE = "https://api.company-information.service.gov.uk";
/** `fixtures` mode reads from here: a reserved `.test` name, so a fixture URL can never reach the real register. */
export const CH_FIXTURE_BASE = "https://api.companies-house.fixture.test";
/** The public register page of a company: the provenance URL of every row. */
export const CH_REGISTER_PAGE = "https://find-and-update.company-information.service.gov.uk/company/";
export const CH_PAGE_SIZE = 100;
/** The advanced search pages no further than this start index. */
export const CH_MAX_START_INDEX = 9_900;
export const CH_MAX_TERMS = 5;
export const CH_MAX_SIC = 20;

const COMPANY_NUMBER = /^[A-Z0-9]{8}$/;
const SIC = /^\d{4,5}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class CompaniesHouseError extends Error {}

/** What a run asks the register: name terms (each its own search) and optional SIC codes. */
export interface ChQuery {
  terms: string[];
  sicCodes: string[];
}

/** One company's facts, ready for `org_prospects`. */
export interface OrgFact {
  registerId: string;
  name: string;
  country: "GB";
  facts: {
    status: string | null;
    type: string | null;
    createdOn: string | null;
    sicCodes: string[];
    office: { locality: string | null; region: string | null; postalCode: string | null; country: string | null };
  };
  url: string;
}

export interface ChPage {
  orgs: OrgFact[];
  /** Items that were not a company we can store (no valid number or name). */
  invalid: number;
  /** Items in the answer, valid or not: the next page starts after them. */
  items: number;
  hits: number | null;
}

/** The run's query from the tool input and the ICP keywords. Throws `CompaniesHouseError` when there is nothing to search. */
export function chQuery(input: Record<string, unknown>, keywords: readonly string[]): ChQuery {
  const rawTerms = Array.isArray(input.terms) ? input.terms : keywords;
  const terms = [...new Set(rawTerms.map((t) => cleanText(t, 100)).filter((t): t is string => Boolean(t)))].slice(0, CH_MAX_TERMS);
  const rawSic = input.sicCodes === undefined ? [] : input.sicCodes;
  if (!Array.isArray(rawSic) || rawSic.length > CH_MAX_SIC || rawSic.some((s) => typeof s !== "string" || !SIC.test(s))) {
    throw new CompaniesHouseError(`sicCodes is a list of up to ${CH_MAX_SIC} SIC codes of 4 or 5 digits`);
  }
  const sicCodes = [...new Set(rawSic as string[])];
  if (terms.length === 0 && sicCodes.length === 0) throw new CompaniesHouseError("Companies House needs terms (or ICP keywords) or sicCodes to search for");
  return { terms: terms.length ? terms : [""], sicCodes };
}

/** One search page. An empty term searches by SIC code only. Active companies only. */
export function chSearchUrl(base: string, query: ChQuery, termIndex: number, startIndex: number, size = CH_PAGE_SIZE): string {
  const url = new URL("/advanced-search/companies", base);
  const term = query.terms[termIndex] ?? "";
  if (term) url.searchParams.set("company_name_includes", term);
  if (query.sicCodes.length) url.searchParams.set("sic_codes", query.sicCodes.join(","));
  url.searchParams.set("company_status", "active");
  url.searchParams.set("size", String(size));
  url.searchParams.set("start_index", String(startIndex));
  return url.href;
}

/** HTTP Basic with the key as the user name and no password (the register's scheme). */
export function chAuthorization(apiKey: string): string {
  return `Basic ${Buffer.from(`${apiKey}:`, "utf8").toString("base64")}`;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const code = (v: unknown): string | null => {
  const t = cleanText(v, 40);
  return t && /^[a-z0-9-]+$/.test(t) ? t : null;
};

/** Reads one answer. Throws `CompaniesHouseError` when the body is not the search answer. */
export function parseChPage(body: string): ChPage {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new CompaniesHouseError("Companies House answered with something that is not JSON");
  }
  const root = obj(json);
  if (!root || (root.items !== undefined && !Array.isArray(root.items))) throw new CompaniesHouseError("Companies House answered without a list of companies");
  const items = (root.items as unknown[] | undefined) ?? [];
  const hits = typeof root.hits === "number" && Number.isFinite(root.hits) && root.hits >= 0 ? root.hits : null;
  const orgs: OrgFact[] = [];
  let invalid = 0;
  for (const item of items) {
    const r = obj(item);
    const number = typeof r?.company_number === "string" ? r.company_number.trim().toUpperCase() : "";
    const name = cleanText(r?.company_name, 200);
    if (!r || !COMPANY_NUMBER.test(number) || !name) {
      invalid += 1;
      continue;
    }
    const office = obj(r.registered_office_address);
    const created = typeof r.date_of_creation === "string" && DATE.test(r.date_of_creation) ? r.date_of_creation : null;
    const sicCodes = Array.isArray(r.sic_codes) ? r.sic_codes.filter((s): s is string => typeof s === "string" && SIC.test(s)).slice(0, CH_MAX_SIC) : [];
    orgs.push({
      registerId: number,
      name,
      country: "GB",
      facts: {
        status: code(r.company_status),
        type: code(r.company_type),
        createdOn: created,
        sicCodes,
        office: {
          locality: cleanText(office?.locality, 100),
          region: cleanText(office?.region, 100),
          postalCode: cleanText(office?.postal_code, 20),
          country: cleanText(office?.country, 60),
        },
      },
      url: `${CH_REGISTER_PAGE}${number}`,
    });
  }
  return { orgs, invalid, items: items.length, hits };
}

export const CH_MAX_OFFICERS = 50;
const OFFICER_ROLES = new Set(["director", "corporate-director", "nominee-director", "secretary", "corporate-secretary", "nominee-secretary", "llp-member", "llp-designated-member"]);

/** The register's page of a company's officers: the provenance URL of an officer row. */
export const chOfficersPage = (number: string): string => `${CH_REGISTER_PAGE}${number}/officers`;

/** The officers list of one company (`GET /company/{number}/officers`). Read only once a domain is attached (17.12 item 1). */
export function chOfficersUrl(base: string, number: string): string {
  const url = new URL(`/company/${encodeURIComponent(number)}/officers`, base);
  url.searchParams.set("items_per_page", String(CH_MAX_OFFICERS));
  return url.href;
}

export interface ChOfficer {
  name: string;
  role: string;
}

const titleCase = (word: string): string => word.toLowerCase().replace(/(^|[-'’])(\p{L})/gu, (_m, lead: string, c: string) => `${lead}${c.toUpperCase()}`);

/**
 * Current individual officers of a company: a name (the register's `SURNAME, Forenames` turned into `Forenames Surname`) and
 * a role. A resigned officer, a corporate officer, a role we do not list and a name that is not plain letters are not read;
 * nothing else of the officer (address, date of birth, nationality) is ever read. Throws when the body is not JSON.
 */
export function parseChOfficers(body: string): ChOfficer[] {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new CompaniesHouseError("Companies House answered with something that is not JSON");
  }
  const root = obj(json);
  const items = Array.isArray(root?.items) ? (root?.items as unknown[]) : [];
  const out: ChOfficer[] = [];
  for (const item of items) {
    const o = obj(item);
    const role = typeof o?.officer_role === "string" ? o.officer_role.trim().toLowerCase() : "";
    if (!o || o.resigned_on || !OFFICER_ROLES.has(role) || role.startsWith("corporate")) continue;
    const raw = cleanText(o.name, 120);
    if (!raw) continue;
    const [surname, forenames] = raw.includes(",") ? [raw.split(",")[0] as string, raw.split(",").slice(1).join(" ")] : ["", raw];
    const words = `${forenames} ${surname}`.trim().split(/\s+/);
    if (words.length < 2 || words.length > 5 || words.some((w) => !/^[\p{L}][\p{L}'’-]{0,29}$/u.test(w))) continue;
    out.push({ name: words.map(titleCase).join(" "), role: role.replace(/-/g, " ") });
    if (out.length >= CH_MAX_OFFICERS) break;
  }
  return out;
}
