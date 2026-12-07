/**
 * Local proof for a city page (PAR-16197 T3). The agent declares what is specific to the place: roads, landmarks, stats (with a
 * number), an address and directions. A kind counts when one of its strings is in this page's text and in no sibling's text; a
 * stat also needs a number and a sentence that passes the claims rule. A person checks the printed list is real before approving.
 */
import { checkClaims, sentencesOf, type ClientFact } from "./claims.js";

export const PROOF_KINDS = ["roads", "landmarks", "stats", "address", "directions"] as const;
export type ProofKind = (typeof PROOF_KINDS)[number];

/** Proof kinds a city page needs (of five). */
export const MIN_PROOF_KINDS = 3;

export interface LocalProof {
  roads: string[];
  landmarks: string[];
  stats: string[];
  address: string;
  directions: string;
}

export type CountedProof = Partial<Record<ProofKind, string[]>>;

export interface ProofResult {
  /** Strings that counted, by kind. */
  counted: CountedProof;
  /** How many of the five kinds have at least one counted string. */
  kinds: number;
  /** Strings declared but not counted, with the reason. */
  notCounted: Array<{ kind: ProofKind; text: string; why: string }>;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const within = (haystack: string, needle: string): boolean => needle.length > 0 && ` ${haystack} `.includes(` ${needle} `);

/** Reads the `localProof` tool parameter. Anything not a string is dropped; lists are capped. */
export function parseLocalProof(raw: unknown): LocalProof {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.trim().slice(0, 300)).filter(Boolean).slice(0, 10) : []);
  const one = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, 400) : "");
  return { roads: list(o.roads), landmarks: list(o.landmarks), stats: list(o.stats), address: one(o.address), directions: one(o.directions) };
}

/**
 * `pageText` is this page's fragment text, `siblingTexts` the others'. `facts` is the client fact sheet, for the stat sentences.
 */
export function countLocalProof(proof: LocalProof, pageText: string, siblingTexts: readonly string[], facts: ClientFact[]): ProofResult {
  const page = norm(pageText);
  const sibs = siblingTexts.map(norm);
  const counted: CountedProof = {};
  const notCounted: ProofResult["notCounted"] = [];
  const declared: Array<[ProofKind, string]> = [
    ...proof.roads.map((s): [ProofKind, string] => ["roads", s]),
    ...proof.landmarks.map((s): [ProofKind, string] => ["landmarks", s]),
    ...proof.stats.map((s): [ProofKind, string] => ["stats", s]),
    ...(proof.address ? [["address", proof.address] as [ProofKind, string]] : []),
    ...(proof.directions ? [["directions", proof.directions] as [ProofKind, string]] : []),
  ];
  for (const [kind, text] of declared) {
    const n = norm(text);
    const reject = (why: string) => notCounted.push({ kind, text, why });
    if (!within(page, n)) { reject("not in this page's text"); continue; }
    if (sibs.some((s) => within(s, n))) { reject("also on a sibling page"); continue; }
    if (kind === "stats") {
      if (!/\d/.test(text)) { reject("a stat needs a number"); continue; }
      const sentences = sentencesOf(pageText).filter((s) => within(norm(s), n));
      if (sentences.length === 0 || sentences.some((s) => checkClaims([s], facts).length > 0)) { reject("its sentence fails the claims rule"); continue; }
    }
    (counted[kind] ??= []).push(text);
  }
  return { counted, kinds: PROOF_KINDS.filter((k) => (counted[k]?.length ?? 0) > 0).length, notCounted };
}
