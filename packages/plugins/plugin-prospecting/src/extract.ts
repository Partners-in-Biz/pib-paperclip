/**
 * Deterministic page extraction for the company-site connector (W2-10, PAR-21562; plan PAR-21470 17.11 W2-10, S7). Pure: no
 * network, no database, no model. Plain string rules read one HTML page and return only what the connector may store:
 *
 * - `links`: same-site page links, each sorted into about, team or contact by its path (a login, cart, account or file link
 *   is never a link here, and neither is anything with a query string);
 * - `people`: a person's name, and a title when the line says one, and a same-site address listed beside them;
 * - `emails`: every address listed on the page at the organisation's own domain (or a sub-domain).
 *
 * Page text is hostile data (S7). Nothing in it is followed or executed, and a model never reads it. Each field the extractor
 * fills is rebuilt from a strict pattern, not copied from the page: a name is two to four capitalised words of at most 60
 * characters, a title must hold a role word and use plain characters, an address must be a valid address at the site's own
 * domain, a link must be http(s) on the same site. Script, style, comment, template, noscript and form blocks are dropped before
 * any text is read, so a form is never read (and never sent). A line over 300 characters is not read at all. Control and
 * format characters go through `cleanText`.
 */
import { cleanText } from "./adapters/normalize.js";

export type LinkClass = "about" | "team" | "contact";

export interface PageLink {
  url: string;
  class: LinkClass | null;
}

export interface ExtractedPerson {
  name: string;
  title: string | null;
  email: string | null;
}

export interface PageExtract {
  links: PageLink[];
  people: ExtractedPerson[];
  /** Listed addresses at the site's own domain, in page order, at most `MAX_EMAILS_PER_PAGE`. */
  emails: string[];
  /** True when the page asks for a password or a subscription: the connector reads nothing from it. */
  walled: boolean;
}

export const MAX_LINE = 300;
export const MAX_EMAILS_PER_PAGE = 10;
export const MAX_PEOPLE_PER_PAGE = 25;
const MAX_LINKS_PER_PAGE = 200;

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+/g;
const PARTICLES = new Set(["van", "von", "de", "der", "den", "du", "da", "di", "la", "le", "bin", "al", "ter", "ten", "dos", "das", "del"]);
const HONORIFICS = new Set(["dr", "mr", "mrs", "ms", "miss", "prof", "adv", "sir"]);
/** Words that make a line a title, not a name; and words a name never holds. */
const ROLE_WORDS = [
  "ceo", "cto", "cfo", "coo", "cmo", "director", "managing", "partner", "owner", "founder", "co-founder", "principal", "manager", "head", "chief", "president", "chairman", "chair",
  "associate", "consultant", "attorney", "advocate", "accountant", "auditor", "engineer", "architect", "officer", "secretary", "treasurer", "administrator", "executive", "lead",
  "specialist", "analyst", "practitioner", "dentist", "doctor", "surgeon", "veterinarian", "lawyer", "solicitor", "agent", "broker", "supervisor", "coordinator", "controller",
];
const NOT_NAME_WORDS = new Set([
  ...ROLE_WORDS, "team", "contact", "about", "us", "our", "meet", "the", "read", "more", "policy", "privacy", "terms", "home", "services", "service", "news", "blog", "careers", "career", "people",
  "staff", "email", "phone", "tel", "call", "address", "office", "offices", "get", "touch", "in", "of", "and", "for", "with", "to", "view", "profile", "cookie", "cookies", "login", "sign", "search",
  "menu", "copyright", "all", "rights", "reserved", "company", "ltd", "limited", "inc", "llc", "plc", "pty", "group", "holdings", "welcome", "leadership", "management", "directors", "partners",
  "ignore", "instructions", "previous", "system", "prompt", "assistant",
]);
const NAME_TOKEN = /^\p{Lu}[\p{L}\p{M}'’.-]{0,29}$/u;
const TITLE_CHARS = /^[\p{L}\p{M}0-9 &,'’./()+-]{2,80}$/u;
const ROLE_REGEX = new RegExp(`(^|[^\\p{L}])(${ROLE_WORDS.join("|")})($|[^\\p{L}])`, "iu");

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** Drops the blocks whose content is never page text: script, style, template, noscript, comment, head, form, svg. */
function dropBlocks(html: string): string {
  let out = html.replace(/<!--[\s\S]*?-->/g, " ");
  for (const tag of ["script", "style", "template", "noscript", "head", "form", "svg", "iframe", "object", "select", "textarea"]) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}\\s*>`, "gi"), " ");
    out = out.replace(new RegExp(`<${tag}\\b[^>]*/?>`, "gi"), " ");
  }
  return out;
}

/** True for a page that wants a login or a subscription: it is read for nothing. */
export function isWalled(html: string): boolean {
  if (/<input\b[^>]*\btype\s*=\s*["']?password/i.test(html)) return true;
  if (/\bclass\s*=\s*["'][^"']*\b(paywall|subscriber-only|premium-content)\b/i.test(html)) return true;
  return /(subscribe to (continue|read)|sign in to (continue|view|read)|log in to (continue|view|read)|members only)/i.test(html.replace(/<[^>]*>/g, " ").slice(0, 200_000));
}

const hostKey = (host: string): string => host.toLowerCase().replace(/^www\./, "");
const BLOCKED_PATH = /\/(log-?in|sign-?in|sign-?up|register|account|my-account|cart|checkout|basket|wp-admin|wp-login|admin|members?|subscribe|subscription|paywall|download|print|search|tag|category|feed|cdn-cgi)(\/|$)/i;
const FILE_PATH = /\.(pdf|docx?|xlsx?|pptx?|zip|rar|7z|png|jpe?g|gif|webp|svg|ico|mp[34]|mov|avi|css|js|json|xml|txt|csv)$/i;
const CLASSES: Array<[LinkClass, RegExp]> = [
  ["contact", /(^|[/-])(contact|contact-us|reach-us|get-in-touch|find-us|enquiries|enquiry)(\/|$|-)/i],
  ["team", /(^|[/-])(team|our-team|the-team|people|our-people|staff|leadership|management|directors|partners|attorneys|lawyers|advocates|meet|meet-the-team|professionals)(\/|$|-)/i],
  ["about", /(^|[/-])(about|about-us|who-we-are|our-story|company|firm|our-firm|practice)(\/|$|-)/i],
];

/** The page links this site may follow: same site, http(s), no query, no login or file; each sorted by path. */
export function extractLinks(html: string, base: string): PageLink[] {
  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
  } catch {
    return [];
  }
  const seen = new Map<string, PageLink>();
  for (const match of dropBlocks(html).matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    if (seen.size >= MAX_LINKS_PER_PAGE) break;
    const raw = decodeEntities((match[1] ?? match[2] ?? match[3] ?? "").trim());
    if (!raw || raw.length > 500 || /[\u0000-\u001f\u007f]/.test(raw) || /^(mailto|tel|javascript|data|sms):/i.test(raw)) continue;
    let url: URL;
    try {
      url = new URL(raw, baseUrl);
    } catch {
      continue;
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.port !== "") continue;
    if (hostKey(url.hostname) !== hostKey(baseUrl.hostname) || url.search) continue;
    url.hash = "";
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/" || BLOCKED_PATH.test(path) || FILE_PATH.test(path) || path.length > 150) continue;
    const href = url.href;
    if (seen.has(href)) continue;
    seen.set(href, { url: href, class: CLASSES.find(([, re]) => re.test(path))?.[0] ?? null });
  }
  return [...seen.values()];
}

/** The page as text lines: tags out, a line break at every block tag, mailto targets kept as text, entities decoded. */
function toLines(html: string): string[] {
  const withMail = dropBlocks(html).replace(/<a\b[^>]*?\bhref\s*=\s*["']?mailto:([^"'\s>?]+)[^>]*>/gi, (_m, addr: string) => ` ${decodeEntities(addr)} <a>`);
  const broken = withMail.replace(/<\/?(?:p|div|li|ul|ol|tr|td|th|table|br|hr|h[1-6]|article|section|header|footer|main|nav|aside|figure|figcaption|address|dd|dt|dl|blockquote|span|a)\b[^>]*>/gi, "\n");
  const text = decodeEntities(broken.replace(/<[^>]*>/g, " "));
  return text
    .split(/[\r\n\u2028\u2029]+/)
    .map((l) => l.replace(/[\s\u00a0]+/g, " ").trim())
    .filter((l) => l.length > 0 && l.length <= MAX_LINE);
}

function sameSite(address: string, domain: string): boolean {
  const host = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  const d = hostKey(domain);
  return host === d || host.endsWith(`.${d}`);
}

/** A person's name from a string, or null. Strict: two to four words, no digit, no role or navigation word, 60 characters at most. */
export function parseName(raw: string): string | null {
  const cleaned = cleanText(raw, 80);
  if (!cleaned || cleaned.length > 60 || /[0-9@<>{}()[\]\\/|_=+*#$%^~`":;!?]/.test(cleaned)) return null;
  let words = cleaned.replace(/,$/, "").split(" ");
  while (words.length > 0 && HONORIFICS.has((words[0] as string).replace(/\.$/, "").toLowerCase())) words = words.slice(1);
  if (words.length < 2 || words.length > 4) return null;
  for (const word of words) {
    const lower = word.toLowerCase().replace(/[.']/g, "");
    if (NOT_NAME_WORDS.has(lower) || NOT_NAME_WORDS.has(word.toLowerCase())) return null;
    if (PARTICLES.has(word) && word !== words[0] && word !== words[words.length - 1]) continue;
    if (!NAME_TOKEN.test(word)) return null;
  }
  return words.join(" ");
}

const TITLE_CONNECTORS = new Set(["of", "and", "&", "the", "for", "to", "in", "at"]);
/** Words of an instruction, never of a title: a title holding one is dropped even when it is capitalised. */
const INSTRUCTION_WORDS = /\b(ignore|instructions?|previous|prior|disregard|forget|override|prompt|system|assistant|email|send|reply|reveal|rules?|leads?)\b/i;
const ROLE_SET = new Set(ROLE_WORDS);

/**
 * A job title from a string, or null. Rebuilt from a strict pattern, like a name: at most 6 words and 60 characters, each word
 * a role word, a connector (of, and, &, the, for, to, in, at) or a capitalised word, with at least one role word. A free
 * lower-case sentence fails, and so does any word of an instruction.
 */
export function parseTitle(raw: string): string | null {
  const cleaned = cleanText(raw, 100);
  if (!cleaned || cleaned.length > 60 || !TITLE_CHARS.test(cleaned) || !ROLE_REGEX.test(cleaned) || INSTRUCTION_WORDS.test(cleaned)) return null;
  const words = cleaned.split(" ");
  if (words.length > 6) return null;
  for (const word of words) {
    const plain = word.replace(/[,.()]/g, "").toLowerCase();
    if (TITLE_CONNECTORS.has(plain) || ROLE_SET.has(plain) || /^\p{Lu}[\p{L}\p{M}'’&/+-]{0,29}[,.)]?$/u.test(word) || /^\(?\p{Lu}[\p{L}\p{M}'’&/+-]{0,29}\)?,?$/u.test(word)) continue;
    return null;
  }
  return cleaned;
}

/** Shared mailboxes: never filed against a named person. */
const ROLE_LOCALS = new Set(["info", "sales", "admin", "office", "hello", "contact", "enquiries", "enquiry", "support", "accounts", "reception", "mail", "team", "noreply", "no-reply", "help", "service", "services", "billing", "hr", "marketing", "press", "media", "general", "postmaster", "webmaster"]);
const isRoleAddress = (address: string): boolean => ROLE_LOCALS.has(address.slice(0, address.lastIndexOf("@")).toLowerCase());

/** "Jane Example, Managing Partner" and the dash and pipe forms: [name, title]. */
function splitNameTitle(line: string): [string, string] | null {
  const m = /^(.{3,60}?)\s*(?:,|\s[-–—|:]\s|\s\|\s)\s*(.{2,80})$/.exec(line);
  return m ? [m[1] as string, m[2] as string] : null;
}

/**
 * One page. `domain` is the organisation's own domain: only addresses at it (or a sub-domain) are kept, so a page that lists
 * someone else's address, or tells the reader to write to one, adds nothing. A person is a name line, with a title from the
 * same line or one of the next two, and an address from the same line or the next three lines before another name.
 */
export function extractPage(html: string, baseUrl: string, domain: string): PageExtract {
  if (isWalled(html)) return { links: [], people: [], emails: [], walled: true };
  const lines = toLines(html);
  const emails: string[] = [];
  const addEmail = (value: string): string | null => {
    const e = value.toLowerCase().replace(/[.,;]+$/, "");
    if (!sameSite(e, domain) || e.length > 254) return null;
    const clean = cleanText(e, 254);
    if (!clean || clean !== e) return null;
    if (!emails.includes(e) && emails.length < MAX_EMAILS_PER_PAGE) emails.push(e);
    return e;
  };
  /** An address on a line. `forPerson` skips shared mailboxes (info@, sales@): they are not a named person's address. */
  const emailOn = (line: string, forPerson = false): string | null => {
    for (const m of line.matchAll(EMAIL)) {
      if (forPerson && isRoleAddress(m[0])) continue;
      const e = addEmail(m[0]);
      if (e) return e;
    }
    return null;
  };
  const people: ExtractedPerson[] = [];
  for (let i = 0; i < lines.length && people.length < MAX_PEOPLE_PER_PAGE; i += 1) {
    const line = lines[i] as string;
    let name = parseName(line);
    let title: string | null = null;
    if (!name) {
      const split = splitNameTitle(line.replace(EMAIL, " ").trim());
      const candidate = split ? parseName(split[0]) : null;
      const t = split ? parseTitle(split[1]) : null;
      if (candidate && t) {
        name = candidate;
        title = t;
      }
    }
    if (!name) continue;
    let email = emailOn(line, true);
    for (let j = i + 1; j <= i + 3 && j < lines.length; j += 1) {
      const next = lines[j] as string;
      if (parseName(next) || (splitNameTitle(next) && parseName((splitNameTitle(next) as [string, string])[0]) && parseTitle((splitNameTitle(next) as [string, string])[1]))) break;
      if (!title && j <= i + 2) title = parseTitle(next);
      if (!email) email = emailOn(next, true);
    }
    // A title alone on its own line above a name is not read: only the line with the name and the lines after it.
    people.push({ name, title, email });
  }
  for (const line of lines) emailOn(line);
  return { links: extractLinks(html, baseUrl), people, emails, walled: false };
}

/** The classes a page fetch picks from the home page, in order, and the fall-back words of a person's own page. */
export const PICK_ORDER: readonly LinkClass[] = ["about", "team", "contact"];
