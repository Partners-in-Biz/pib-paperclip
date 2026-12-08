/**
 * A campaign's own merge fields (PAR-15826 plan rev 2), e.g. `{{offer_code}}` in
 * `https://apps.apple.com/redeem?ctx=offercodes&id=6761457423&code={{offer_code}}`.
 *
 * Values live per campaign in `campaign_merge_values`, keyed by the contact's email
 * (lower-cased `campaignAddress`). A field is declared on a campaign when it has a row.
 * Everything here is pure: the checks preflight, launch and enrollment run on the whole
 * audience (`mergeGaps`), and the guard every send path runs on what it rendered
 * (`renderGaps`). A contact with no value, or a value that is not safe inside a link,
 * is never sent a blank or the literal token.
 */
import { createHash } from "node:crypto";
import { BUILT_IN_MERGE_KEYS, campaignAddress, MERGE_TOKEN_SOURCE, type CampaignStepDraft } from "./domain.js";
import { extractLinks } from "./links.js";

/** field -> email -> value, for one campaign. */
export type MergeValues = Map<string, Map<string, string>>;

export const MERGE_MAX_ROWS = 1000;
export const MERGE_VALUE_MAX = 200;
const BUILT_IN = new Set<string>(BUILT_IN_MERGE_KEYS);

/** What is wrong with a field key, or null. A key is lower case, starts with a letter, at most 40 characters, and is not a built-in field. */
export function mergeKeyProblem(key: string): string | null {
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) return "field must be lower case letters, digits and _, start with a letter, at most 40 characters (like offer_code)";
  if (BUILT_IN.has(key)) return `${key} is a built-in field: it is filled from the contact`;
  return null;
}

/** What is wrong with a value, or null: 1 to 200 characters, no control characters and none of < > " ' { } \ or a backtick. */
export function mergeValueProblem(value: string): string | null {
  if (value.length < 1 || value.length > MERGE_VALUE_MAX) return `the value must be 1 to ${MERGE_VALUE_MAX} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return "the value has a control character (a line break or tab)";
  if (/[<>"'{}\\`]/.test(value)) return "the value has one of < > \" ' { } \\ or a backtick";
  return null;
}

/** A value that may sit inside a link as written: letters, digits and . _ ~ - only. */
export function linkSafeValue(value: string): boolean {
  return /^[A-Za-z0-9._~-]+$/.test(value);
}

/** `{{ Offer_Code }}` -> `{{offer_code}}` (a fallback is kept), so spaces inside the braces cannot hide a token from `extractLinks`. */
export function normalizeTokens(text: string): string {
  return text.replace(new RegExp(MERGE_TOKEN_SOURCE, "gi"), (_match, key: string, fallback: string | undefined) => `{{${key.toLowerCase()}${fallback === undefined ? "" : `|${fallback.trim()}`}}}`);
}

/** Every text of a step a recipient gets: subject, body, HTML body and the WhatsApp template variables. */
export function stepTexts(step: Pick<CampaignStepDraft, "subject" | "body" | "htmlBody" | "templateVars">): string[] {
  return [step.subject, step.body, step.htmlBody ?? "", ...(step.templateVars ?? [])];
}

export interface TokenUse {
  key: string;
  fallback: boolean;
  inLink: boolean;
}

/** The merge tokens of a step (lower-cased keys), each with whether it has a fallback and whether it sits inside a link. */
export function stepTokens(step: Pick<CampaignStepDraft, "subject" | "body" | "htmlBody" | "templateVars">): TokenUse[] {
  const out = new Map<string, TokenUse>();
  for (const raw of stepTexts(step)) {
    const text = normalizeTokens(raw);
    const linked = new Set<string>();
    for (const url of extractLinks(text)) for (const match of url.matchAll(new RegExp(MERGE_TOKEN_SOURCE, "gi"))) linked.add(match[1]!.toLowerCase());
    for (const match of text.matchAll(new RegExp(MERGE_TOKEN_SOURCE, "gi"))) {
      const key = match[1]!.toLowerCase();
      const use = out.get(key) ?? { key, fallback: false, inLink: false };
      if (match[2] !== undefined) use.fallback = true;
      if (linked.has(key)) use.inLink = true;
      out.set(key, use);
    }
  }
  return [...out.values()];
}

/** The campaign's own fields a step uses (built-in fields left out). */
export function customKeysOf(step: Pick<CampaignStepDraft, "subject" | "body" | "htmlBody" | "templateVars">): string[] {
  return stepTokens(step).map((use) => use.key).filter((key) => !BUILT_IN.has(key));
}

type Person = { id: string; name: string; emails?: string[] | null };

export interface MergeGaps {
  /** Declared fields the steps use. */
  used: string[];
  missing: Array<{ field: string; contacts: Array<{ id: string; name: string }> }>;
  unsafeInLink: Array<{ field: string; contacts: Array<{ id: string; name: string }> }>;
  /** Declared fields written with a fallback (`{{offer_code|x}}`): a real value or no send. */
  fallback: string[];
  /** Values whose email is nobody in the audience. */
  unmatched: Array<{ field: string; count: number }>;
  /** The same value on more than one email (an offer code is single-use). The value itself is never reported. */
  duplicates: Array<{ field: string; emails: number }>;
}

/** Per declared field the steps use: who has no value, whose value is unsafe in a link, fallbacks, and values matching nobody or shared. */
export function mergeGaps(steps: CampaignStepDraft[], contacts: Person[], values: MergeValues): MergeGaps {
  const uses = new Map<string, TokenUse>();
  for (const step of steps) {
    for (const use of stepTokens(step)) {
      if (!values.has(use.key) || BUILT_IN.has(use.key)) continue;
      const seen = uses.get(use.key) ?? { ...use };
      seen.fallback ||= use.fallback;
      seen.inLink ||= use.inLink;
      uses.set(use.key, seen);
    }
  }
  const gaps: MergeGaps = { used: [...uses.keys()].sort(), missing: [], unsafeInLink: [], fallback: [], unmatched: [], duplicates: [] };
  const addresses = new Set(contacts.map((person) => campaignAddress(person.emails)).filter((email): email is string => Boolean(email)));
  for (const field of gaps.used) {
    const use = uses.get(field)!;
    const rows = values.get(field)!;
    if (use.fallback) gaps.fallback.push(field);
    const missing: Array<{ id: string; name: string }> = [];
    const unsafe: Array<{ id: string; name: string }> = [];
    for (const person of contacts) {
      const email = campaignAddress(person.emails);
      const value = email ? rows.get(email) : undefined;
      if (!value) missing.push({ id: person.id, name: person.name });
      else if (use.inLink && !linkSafeValue(value)) unsafe.push({ id: person.id, name: person.name });
    }
    if (missing.length) gaps.missing.push({ field, contacts: missing });
    if (unsafe.length) gaps.unsafeInLink.push({ field, contacts: unsafe });
    const unmatched = [...rows.keys()].filter((email) => !addresses.has(email)).length;
    if (unmatched) gaps.unmatched.push({ field, count: unmatched });
    const byValue = new Map<string, number>();
    for (const value of rows.values()) byValue.set(value, (byValue.get(value) ?? 0) + 1);
    const shared = [...byValue.values()].filter((count) => count > 1).reduce((total, count) => total + count, 0);
    if (shared) gaps.duplicates.push({ field, emails: shared });
  }
  return gaps;
}

/** True when a contact may not be sent this campaign: a value is missing, unsafe in a link, or a field has a fallback. */
export function hasBlockingGap(gaps: MergeGaps): boolean {
  return gaps.missing.length > 0 || gaps.unsafeInLink.length > 0 || gaps.fallback.length > 0;
}

/** "Ada Lovelace, Bob Builder and 3 more": the first ten names and a count. */
export function namesLine(contacts: Array<{ name: string }>): string {
  const shown = contacts.slice(0, 10).map((person) => person.name || "(no name)");
  return `${shown.join(", ")}${contacts.length > 10 ? ` and ${contacts.length - 10} more` : ""}`;
}

/** One sentence per blocking gap, for an error a person or agent reads. */
export function gapSentences(gaps: MergeGaps): string[] {
  return [
    ...gaps.missing.map((gap) => `{{${gap.field}}} has no value for ${gap.contacts.length} contact${gap.contacts.length === 1 ? "" : "s"}: ${namesLine(gap.contacts)}.`),
    ...gaps.unsafeInLink.map((gap) => `{{${gap.field}}} sits in a link, and the value of ${gap.contacts.length} contact${gap.contacts.length === 1 ? "" : "s"} has characters a link cannot carry (only letters, digits and . _ ~ -): ${namesLine(gap.contacts)}.`),
    ...gaps.fallback.map((field) => `{{${field}|...}} has a fallback: a campaign's own field takes a real value per contact or nothing goes out. Write {{${field}}}.`),
  ];
}

/**
 * The send guard: what is still wrong in a message after it was filled in for one contact. Any `{{token}}` left in a rendered
 * text (a missing value, a values read that failed, a field nobody declared) and a value of a link token that is not link-safe.
 * Empty means the message may go out.
 */
export function renderGaps(rendered: string[], step: Pick<CampaignStepDraft, "subject" | "body" | "htmlBody" | "templateVars">, custom: Record<string, string> | undefined): string[] {
  const gaps = new Set<string>();
  for (const text of rendered) for (const match of text.matchAll(/\{\{\s*([A-Za-z][A-Za-z0-9_]*)/g)) gaps.add(`{{${match[1]!.toLowerCase()}}}`);
  for (const use of stepTokens(step)) {
    const value = custom && Object.hasOwn(custom, use.key) ? custom[use.key] : undefined;
    if (use.inLink && value && !linkSafeValue(value)) gaps.add(`{{${use.key}}} (not safe in a link)`);
  }
  return [...gaps];
}

/** sha256 of the sorted `email<TAB>value` lines: the same rows give the same hash, so a load can be compared with its source. */
export function rowsHash(rows: Array<{ email: string; value: string }>): string {
  const lines = rows.map((row) => `${row.email}\t${row.value}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}
