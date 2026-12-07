/**
 * The creative bar for a preview's copy. `create-preview` scores the proposed words with the kit's rubric and hands the
 * score and the notes back, and the Reviewer's check issue carries them. It advises: the claims rule and the Reviewer
 * still decide, so a low score never refuses a preview.
 */
import { scoreCreative, type CreativeRubricResult } from "@partnersinbiz/pib-plugin-kit";
import { analyseAnswerBlocks } from "../checks/geo.js";
import { htmlToText } from "./claims.js";
import type { PreviewChanges } from "./preview.js";

/**
 * Tone is not scored here, so the kit counts it at 10 of 20 and a preview can reach at most 80 of 100. The kit's bar of
 * 80 would then pass only a perfect page, so the web bar is 70.
 */
export const WEB_PASS_SCORE = 70;

export interface PreviewRubric {
  score: number;
  pass: boolean;
  parts: CreativeRubricResult["parts"];
  notes: string[];
  blockers: string[];
}

/** The copy as a reader meets it: the headline first, then the description and the body text. Null when there is no copy. */
export function previewCopy(changes: PreviewChanges): string | null {
  const parts = [changes.h1 ?? changes.title, changes.metaDescription, changes.bodyHtml ? htmlToText(changes.bodyHtml) : undefined]
    .map((p) => p?.replace(/[ \t]+/g, " ").trim())
    .filter((p): p is string => Boolean(p));
  return parts.length > 0 ? parts.join("\n") : null;
}

export function scorePreviewCopy(changes: PreviewChanges): PreviewRubric | null {
  const text = previewCopy(changes);
  if (!text) return null;
  const r = scoreCreative({ platform: "web", text });
  return { score: r.score, pass: r.score >= WEB_PASS_SCORE, parts: r.parts, notes: r.notes, blockers: r.blockers.map((b) => b.text) };
}

export function rubricLines(r: PreviewRubric): string[] {
  const p = r.parts;
  return [
    `Creative score: ${r.score}/100, ${r.pass ? "passes" : `below the bar of ${WEB_PASS_SCORE}`} (hook ${p.hook}, clarity ${p.clarity}, brand ${p.brand}, cta ${p.cta}, format ${p.format}). Advice only: tone is unscored and counts 10 of 20, so the score is capped and the bar is lowered to match. Judge tone yourself.`,
    ...r.blockers.map((b) => `Blocker: ${b}`),
    ...r.notes.map((n) => `Rubric note: ${n}`),
  ];
}

// ---------------------------------------------------------------------------
// Money pages (hire guide, comparison, service × city). Advice only, like the copy score above.
// ---------------------------------------------------------------------------

/** Template keys whose previews get the money-page score in the reviewer brief. */
export const MONEY_PAGE_KEYS: ReadonlySet<string> = new Set(["w5-hire-guide", "w6-comparison", "w12-service-city"]);

export interface MoneyPageCheck {
  id: "service-city-heading" | "qa-blocks" | "hiring-criteria" | "cta" | "proof";
  ok: boolean;
  /** Null when the check could not run (no service or city was given). */
  checked: boolean;
  note: string;
}

export interface MoneyPageScore {
  pass: boolean;
  passed: number;
  total: number;
  checks: MoneyPageCheck[];
}

/** A hiring-criteria or comparison section: a heading (h2 to h4) that says so, not a word anywhere in the text. */
const HIRING_HEADING = /\b(how to (choose|pick|hire|select)|who (should|to) (i )?hire|what to (ask|look for|check)|questions to ask|hiring (criteria|checklist)|when to (hire|call)|compar(e|ison|ing)|\bvs\.?\b|versus|options?|costs?)\b/i;
/** A call to action is a link: tel:, sms:, WhatsApp, or a link whose path or host is a booking page (not "facebook.com"). */
const CTA_LINK = /href\s*=\s*["']\s*(?:tel:|sms:|https?:\/\/(?:wa\.me|api\.whatsapp\.com|calendly\.com|(?:book|booking)\.)|[^"']*?(?:\/(?:book|booking|book-now|schedule|appointment|quote|get-a-quote)(?:[\/?#"'-]|\b)|[?&](?:book|booking)=))/i;
/** Proof is a quoted review, a rating, or a count (never a bare word like "review"). */
const PROOF = /<blockquote\b|\b\d(?:\.\d)?\s*(?:\/\s*5|stars?)\b|\b\d[\d,]*\+?\s*(?:reviews|jobs|clients|customers|projects|years)\b/i;

/** Agent-supplied text inside a brief: one line, no backticks, in inline code, so it reads as data (rule PAR-8137). */
export function fence(value: string | null | undefined): string {
  return `\`${String(value ?? "").replace(/[\r\n\u2028\u2029`]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)}\``;
}

function tagText(html: string, tag: string): string {
  const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(html);
  return m ? htmlToText(m[1]!).toLowerCase() : "";
}

/**
 * Scores a money page (a hire guide, a comparison or a service × city page): service and city in the title and H1, at
 * least 3 Q&A blocks, a hiring-criteria or comparison section, a `tel:` or booking CTA and one proof element. Advice
 * only: the claims rule and the Reviewer still decide. A check with no service or city given is not counted.
 */
export function scoreMoneyPage(html: string, input: { service?: string | null; city?: string | null }): MoneyPageScore {
  const head = `${tagText(html, "title")} ${tagText(html, "h1")}`;
  const service = input.service?.trim().toLowerCase();
  const city = input.city?.trim().toLowerCase();
  const known = Boolean(service && city);
  const answers = analyseAnswerBlocks(html, "");
  const checks: MoneyPageCheck[] = [
    {
      id: "service-city-heading",
      checked: known,
      ok: known && head.includes(service!) && head.includes(city!),
      note: known ? `Put the service (${fence(input.service)}) and the city (${fence(input.city)}) in the title and the H1.` : "No service and city were given, so the title and H1 were not checked.",
    },
    { id: "qa-blocks", checked: true, ok: answers.directAnswers >= 3, note: `${answers.directAnswers} question headings with a short direct answer; at least 3 are needed.` },
    { id: "hiring-criteria", checked: true, ok: [...html.matchAll(/<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>/gi)].some((m) => HIRING_HEADING.test(htmlToText(m[1]!))), note: "Add a hiring-criteria or comparison section (what to ask, what to check, when to hire a pro)." },
    { id: "cta", checked: true, ok: CTA_LINK.test(html), note: "Add a phone (tel:) or booking call to action." },
    { id: "proof", checked: true, ok: PROOF.test(html), note: "Add one real proof element: a review, a finished job, a number from the client." },
  ];
  const counted = checks.filter((c) => c.checked);
  const passed = counted.filter((c) => c.ok).length;
  return { pass: counted.length > 0 && passed === counted.length, passed, total: counted.length, checks };
}

/** The page as the scorer reads it: the preview's title and headline, then the added body. Null when there is no body. */
export function moneyPageHtml(changes: PreviewChanges): string | null {
  if (!changes.bodyHtml) return null;
  const title = changes.title ? `<title>${changes.title}</title>` : "";
  const h1 = changes.h1 && !/<h1\b/i.test(changes.bodyHtml) ? `<h1>${changes.h1}</h1>` : "";
  return `${title}${h1}${changes.bodyHtml}`;
}

export function moneyPageLines(r: MoneyPageScore): string[] {
  return [
    `Money-page check: ${r.passed}/${r.total} ${r.pass ? "passes" : "has gaps"}. Advice only: you decide.`,
    ...r.checks.filter((c) => c.checked && !c.ok).map((c) => `Money-page note: ${c.note}`),
    ...r.checks.filter((c) => !c.checked).map((c) => `Money-page note: ${c.note}`),
  ];
}
