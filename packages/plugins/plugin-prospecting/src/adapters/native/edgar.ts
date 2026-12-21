/**
 * The SEC EDGAR connector (W2-09, PAR-21561; plan PAR-21470 17.11 and 17.12 item 1). Pure: it builds the two kinds of URL
 * and reads their answers. The queued-run job (`native-runs.ts`) fetches through the polite fetcher (declared User-Agent, the
 * policy's interval, robots.txt) and writes what this returns into `org_prospects`.
 *
 * - Two reads. `company_tickers.json` (one request; name and CIK of every listed filer) is matched against the run's name
 *   terms; then one submissions file per matched company (`data.sec.gov/submissions/CIK##########.json`) gives its facts.
 * - Company facts only: name, CIK, SIC and its text, state of incorporation, entity type, tickers, business address. No
 *   officer or other person name is read, and any other field in an answer (a hostile one included) is never read.
 * - Every row records a filing URL: the latest 10-K (else the latest filing of any form) on www.sec.gov, built from the
 *   accession number and document name after they pass a strict pattern. A company with no filing is not stored.
 * - Every text goes through `cleanText` (S7): control characters out, capped, stored as data and never followed.
 */
import { cleanText } from "../normalize.js";

export const EDGAR_SOURCE_KEY = "native:sec-edgar";
export const EDGAR_WWW = "https://www.sec.gov";
export const EDGAR_DATA = "https://data.sec.gov";
/** `fixtures` mode reads from these: reserved `.test` names, so a fixture URL can never reach the real site. */
export const EDGAR_FIXTURE_WWW = "https://www.sec.fixture.test";
export const EDGAR_FIXTURE_DATA = "https://data.sec.fixture.test";
export const EDGAR_MAX_TERMS = 5;
/** Matches kept from the tickers file before the run's own limit applies. */
export const EDGAR_MAX_MATCHES = 500;

const CIK = /^\d{1,10}$/;
const SIC = /^\d{4}$/;
const ACCESSION = /^\d{10}-\d{2}-\d{6}$/;
const DOCUMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const STATE = /^[A-Z0-9]{2}$/;
const TICKER = /^[A-Z0-9.-]{1,12}$/;

export class EdgarError extends Error {}

export interface EdgarMatch {
  cik: string;
  name: string;
}

export interface EdgarOrg {
  registerId: string;
  name: string;
  country: "US";
  facts: {
    sic: string | null;
    sicDescription: string | null;
    entityType: string | null;
    stateOfIncorporation: string | null;
    tickers: string[];
    office: { city: string | null; region: string | null; postalCode: string | null };
    filing: { form: string | null; filedOn: string | null };
  };
  /** The filing page: the provenance URL of the row. */
  url: string;
}

export const cik10 = (cik: string): string => cik.padStart(10, "0");
export const edgarTickersUrl = (www: string): string => new URL("/files/company_tickers.json", www).href;
export const edgarSubmissionsUrl = (data: string, cik: string): string => new URL(`/submissions/CIK${cik10(cik)}.json`, data).href;

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The run's name terms from the tool input and the ICP keywords. EDGAR needs at least one: it has no search by SIC alone. */
export function edgarTerms(input: Record<string, unknown>, keywords: readonly string[]): string[] {
  const raw = Array.isArray(input.terms) ? input.terms : keywords;
  const terms = [...new Set(raw.map((t) => cleanText(t, 100)?.toLowerCase()).filter((t): t is string => Boolean(t)))].slice(0, EDGAR_MAX_TERMS);
  if (terms.length === 0) throw new EdgarError("SEC EDGAR needs terms (or ICP keywords) to search company names for");
  return terms;
}

/** SIC codes the run keeps (4 digits); empty keeps every company. */
export function edgarSic(input: Record<string, unknown>): string[] {
  const raw = input.sicCodes === undefined ? [] : input.sicCodes;
  if (!Array.isArray(raw) || raw.length > 20 || raw.some((s) => typeof s !== "string" || !SIC.test(s))) throw new EdgarError("sicCodes is a list of up to 20 SIC codes of 4 digits");
  return [...new Set(raw as string[])];
}

/** Listed filers whose name holds any term, in CIK order (the cursor of a resumed run is an index into this list). */
export function parseEdgarTickers(body: string, terms: readonly string[]): EdgarMatch[] {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new EdgarError("SEC EDGAR answered with something that is not JSON");
  }
  const root = obj(json);
  if (!root) throw new EdgarError("SEC EDGAR answered without a list of companies");
  const seen = new Map<string, EdgarMatch>();
  for (const value of Object.values(root)) {
    const row = obj(value);
    const cik = typeof row?.cik_str === "number" && Number.isSafeInteger(row.cik_str) && row.cik_str > 0 ? String(row.cik_str) : typeof row?.cik_str === "string" && CIK.test(row.cik_str) ? String(Number(row.cik_str)) : null;
    const name = cleanText(row?.title, 200);
    if (!cik || !name || cik.length > 10) continue;
    const lower = name.toLowerCase();
    if (terms.some((t) => lower.includes(t)) && !seen.has(cik)) seen.set(cik, { cik, name });
  }
  return [...seen.values()].sort((a, b) => Number(a.cik) - Number(b.cik)).slice(0, EDGAR_MAX_MATCHES);
}

function filingUrl(cik: string, recent: Record<string, unknown> | null): { url: string; form: string | null; filedOn: string | null } | null {
  const list = (k: string) => (Array.isArray(recent?.[k]) ? (recent?.[k] as unknown[]) : []);
  const accessions = list("accessionNumber");
  const documents = list("primaryDocument");
  const forms = list("form");
  const dates = list("filingDate");
  let pick = -1;
  for (let i = 0; i < accessions.length && i < documents.length; i += 1) {
    if (typeof accessions[i] !== "string" || !ACCESSION.test(accessions[i] as string) || typeof documents[i] !== "string" || !DOCUMENT.test(documents[i] as string)) continue;
    if (forms[i] === "10-K") {
      pick = i;
      break;
    }
    if (pick < 0) pick = i;
  }
  if (pick < 0) return null;
  const form = typeof forms[pick] === "string" ? cleanText(forms[pick], 20) : null;
  const filed = typeof dates[pick] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dates[pick] as string) ? (dates[pick] as string) : null;
  return { url: `${EDGAR_WWW}/Archives/edgar/data/${Number(cik)}/${(accessions[pick] as string).replace(/-/g, "")}/${documents[pick] as string}`, form, filedOn: filed };
}

/**
 * Reads one submissions file. Null when it is not this company's, or it names no filing: the row is not stored.
 * Throws `EdgarError` when the body is not JSON.
 */
export function parseEdgarSubmissions(body: string, match: EdgarMatch): EdgarOrg | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new EdgarError("SEC EDGAR answered with something that is not JSON");
  }
  const root = obj(json);
  if (!root) return null;
  const answered = typeof root.cik === "string" ? root.cik : typeof root.cik === "number" ? String(root.cik) : "";
  if (!CIK.test(answered) || Number(answered) !== Number(match.cik)) return null;
  const name = cleanText(root.name, 200) ?? match.name;
  const filing = filingUrl(match.cik, obj(obj(root.filings)?.recent));
  if (!filing) return null;
  const business = obj(obj(root.addresses)?.business);
  const sic = typeof root.sic === "string" && SIC.test(root.sic) ? root.sic : null;
  const state = typeof root.stateOfIncorporation === "string" && STATE.test(root.stateOfIncorporation) ? root.stateOfIncorporation : null;
  const tickers = Array.isArray(root.tickers) ? root.tickers.filter((t): t is string => typeof t === "string" && TICKER.test(t)).slice(0, 10) : [];
  return {
    registerId: cik10(match.cik),
    name,
    country: "US",
    facts: {
      sic,
      sicDescription: cleanText(root.sicDescription, 120),
      entityType: cleanText(root.entityType, 40),
      stateOfIncorporation: state,
      tickers,
      office: { city: cleanText(business?.city, 100), region: cleanText(business?.stateOrCountry, 40), postalCode: cleanText(business?.zipCode, 20) },
      filing: { form: filing.form, filedOn: filing.filedOn },
    },
    url: filing.url,
  };
}
