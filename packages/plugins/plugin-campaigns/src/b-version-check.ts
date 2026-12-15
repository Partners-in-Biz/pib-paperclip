/**
 * Mechanical check on a B version (plan PAR-9192 rev. 2, 5.3, Stage 5b).
 *
 * Pure. Compares a B version's subject and text with A. If any number, currency amount, date, link or sender field
 * differs, or was added or removed, the result is "needs a person", whatever the Reviewer says. Plain wording changes pass.
 */
export interface BVersionContent {
  subject: string;
  body: string;
  fromName?: string | null;
  fromEmail?: string | null;
  replyTo?: string | null;
}

export type BVersionDifferenceKind = "number" | "amount" | "date" | "link" | "sender";

export interface BVersionDifference {
  kind: BVersionDifferenceKind;
  /** Values in A that B lacks (changed or removed). */
  removed: string[];
  /** Values in B that A lacks (changed or added). */
  added: string[];
}

export interface BVersionCheck {
  needsPerson: boolean;
  differences: BVersionDifference[];
}

const LINK = new RegExp(
  [
    "(?<=href\\s*=\\s*[\"'])[^\"'\\s>]+",
    "(?:mailto:)?[a-z0-9._%+-]+@[a-z0-9-]+(?:\\.[a-z0-9-]+)+",
    "(?:https?:\\/\\/|www\\.)[^\\s<>\"')\\]]+",
    "\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:com|net|org|io|co|za|online|app|dev|me)\\b(?:\\/[^\\s<>\"')\\]]*)?",
  ].join("|"),
  "gi",
);
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE = new RegExp(
  [
    "\\b\\d{4}-\\d{1,2}-\\d{1,2}\\b",
    "\\b\\d{1,2}[/.]\\d{1,2}[/.]\\d{2,4}\\b",
    `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b(?:,?\\s+\\d{4})?`,
    `\\b${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4})?`,
  ].join("|"),
  "gi",
);
const NUM = "\\d+(?:,\\d{3})*(?:\\.\\d+)?";
const AMOUNT = new RegExp(
  `(?:[$€£¥]|\\bR(?=\\s?\\d)|\\b(?:USD|EUR|GBP|ZAR)\\s?)\\s?${NUM}|${NUM}\\s?(?:[$€£¥]|\\b(?:USD|EUR|GBP|ZAR|rand|dollars?|euros?)\\b)`,
  "gi",
);
const NUMBER = /\d+(?:[.,]\d+)*/g;

function take(text: string, re: RegExp, norm: (s: string) => string): { found: string[]; rest: string } {
  const found: string[] = [];
  const rest = text.replace(re, (m) => {
    found.push(norm(m));
    return " ";
  });
  return { found, rest };
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, "");

function tokens(c: BVersionContent): Record<Exclude<BVersionDifferenceKind, "sender">, string[]> {
  const text = `${c.subject ?? ""}\n${c.body ?? ""}`;
  const link = take(text, LINK, (s) => s.toLowerCase().replace(/^mailto:/, "").replace(/[.,;:!?]+$/, "").replace(/\/+$/, ""));
  const date = take(link.rest, DATE, squash);
  const amount = take(date.rest, AMOUNT, squash);
  const number = take(amount.rest, NUMBER, (s) => s);
  return { link: link.found, date: date.found, amount: amount.found, number: number.found };
}

/** Multiset difference. */
function minus(a: string[], b: string[]): string[] {
  const left = [...b];
  const out: string[] = [];
  for (const v of a) {
    const i = left.indexOf(v);
    if (i >= 0) left.splice(i, 1);
    else out.push(v);
  }
  return out;
}

function differ(kind: BVersionDifferenceKind, a: string[], b: string[]): BVersionDifference | null {
  const removed = minus(a, b);
  const added = minus(b, a);
  return removed.length || added.length ? { kind, removed, added } : null;
}

const senderField = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

export function checkBVersion(a: BVersionContent, b: BVersionContent): BVersionCheck {
  const ta = tokens(a);
  const tb = tokens(b);
  const differences = (["number", "amount", "date", "link"] as const)
    .map((k) => differ(k, ta[k], tb[k]))
    .filter((d): d is BVersionDifference => d !== null);
  const senderA = [a.fromName, a.fromEmail, a.replyTo].map(senderField);
  const senderB = [b.fromName, b.fromEmail, b.replyTo].map(senderField);
  if (senderA.some((v, i) => v !== senderB[i])) {
    differences.push({ kind: "sender", removed: senderA.filter((v, i) => v && v !== senderB[i]), added: senderB.filter((v, i) => v && v !== senderA[i]) });
  }
  return { needsPerson: differences.length > 0, differences };
}
