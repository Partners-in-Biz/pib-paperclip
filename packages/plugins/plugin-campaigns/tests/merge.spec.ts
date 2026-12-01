/**
 * A campaign's own merge fields (PAR-15826 plan rev 2), the pure parts: rendering, the per-contact gaps preflight and
 * launch check, the send guard on a rendered message, and the preflight rules (AC 4, 5, 9).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { personalize, textToHtml, type CampaignStepDraft } from "../src/domain.js";
import { composeMessage } from "../src/sms.js";
import { linkSafeValue, mergeGaps, mergeKeyProblem, mergeValueProblem, normalizeTokens, renderGaps, rowsHash, stepTokens, type MergeValues } from "../src/merge.js";
import { checkLinks, evaluatePreflight, unfilledPlaceholders, type PreflightFacts } from "../src/preflight.js";

afterEach(() => vi.unstubAllGlobals());

const REDEEM = "https://apps.apple.com/redeem?ctx=offercodes&id=6761457423&code={{offer_code}}";
const email = (over: Partial<CampaignStepDraft> = {}): CampaignStepDraft => ({ position: 1, delayDays: 0, subject: "Your code, {{first_name|there}}", body: `Hi {{first_name}}, redeem here: ${REDEEM}`, htmlBody: null, variant: "a", channel: "email", ...over });
const people = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, name: `Person ${i}`, emails: [`p${i}@x.test`] }));
const values = (field: string, rows: Record<string, string>): MergeValues => new Map([[field, new Map(Object.entries(rows))]]);

describe("rendering a campaign's own field", () => {
  it("fills {{offer_code}} in the redeem link exactly, and html escapes the & only", () => {
    const text = personalize(email().body, { name: "Ada Lovelace", custom: { offer_code: "SCHTEST01" } });
    expect(text).toBe("Hi Ada, redeem here: https://apps.apple.com/redeem?ctx=offercodes&id=6761457423&code=SCHTEST01");
    expect(textToHtml(text)).toContain("https://apps.apple.com/redeem?ctx=offercodes&amp;id=6761457423&amp;code=SCHTEST01");
  });

  it("leaves the token as typed without a value, and ignores a fallback on an own field (the guard holds it)", () => {
    expect(personalize("{{offer_code}}", { name: "Ada" })).toBe("{{offer_code}}");
    expect(personalize("{{offer_code}}", { name: "Ada", custom: { offer_code: "  " } })).toBe("{{offer_code}}");
    expect(personalize("{{offer_code|none}}", { name: "Ada" })).toBe("{{offer_code|none}}");
    // Built-in fields keep their fallback; a key with digits is a token now.
    expect(personalize("{{first_name|there}} {{code1}}", { name: "" , custom: { code1: "X1" } })).toBe("there X1");
    // A custom value never overrides a built-in field, and prototype keys are not values.
    expect(personalize("{{email}} {{constructor}}", { name: "Ada", email: "a@x.test", custom: { email: "evil" } })).toBe("a@x.test {{constructor}}");
  });

  it("fills an own field in a WhatsApp template's variables", () => {
    const step = email({ channel: "whatsapp", subject: "", body: "Your code is ready.", templateRef: "HX0123456789abcdef0123456789abcdef", templateVars: ["{{first_name}}", "{{offer_code}}"] });
    const composed = composeMessage(step, { name: "Ada Lovelace", custom: { offer_code: "SCHTEST01" } });
    expect(composed.template).toEqual({ ref: "HX0123456789abcdef0123456789abcdef", vars: { "1": "Ada", "2": "SCHTEST01" } });
  });
});

describe("keys, values and tokens", () => {
  it("checks field keys and values", () => {
    expect(mergeKeyProblem("offer_code")).toBeNull();
    expect(mergeKeyProblem("first_name")).toMatch(/built-in/);
    for (const bad of ["Offer", "1code", "offer-code", "a".repeat(41), ""]) expect(mergeKeyProblem(bad)).not.toBeNull();
    expect(mergeValueProblem("SCHTEST01")).toBeNull();
    for (const bad of ["", "x".repeat(201), "a<b", "a\"b", "a'b", "{x}", "a\\b", "a`b", "a\nb"]) expect(mergeValueProblem(bad)).not.toBeNull();
    expect(linkSafeValue("AB-12_x.y~z")).toBe(true);
    expect(linkSafeValue("AB 12")).toBe(false);
    expect(linkSafeValue("a&b")).toBe(false);
  });

  it("normalises spaces inside braces, so a link token cannot hide", () => {
    expect(normalizeTokens("{{ Offer_Code }} and {{ first_name | there }}")).toBe("{{offer_code}} and {{first_name|there}}");
    const uses = stepTokens(email({ body: "https://x.test/r?code={{ offer_code }}" }));
    expect(uses.find((use) => use.key === "offer_code")).toMatchObject({ inLink: true, fallback: false });
  });

  it("rowsHash is the same for the same rows in any order", () => {
    const a = rowsHash([{ email: "a@x.test", value: "1" }, { email: "b@x.test", value: "2" }]);
    expect(rowsHash([{ email: "b@x.test", value: "2" }, { email: "a@x.test", value: "1" }])).toBe(a);
    expect(rowsHash([{ email: "a@x.test", value: "1" }])).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("mergeGaps", () => {
  it("names who has no value (all of them, the text shows ten), whose value is unsafe in a link, and fallbacks", () => {
    const audience = people(12);
    const v = values("offer_code", { "p0@x.test": "OK1", "p1@x.test": "HAS SPACE" });
    const gaps = mergeGaps([email()], audience, v);
    expect(gaps.used).toEqual(["offer_code"]);
    expect(gaps.missing[0]!.contacts.map((c) => c.id)).toEqual(audience.slice(2).map((c) => c.id));
    expect(gaps.unsafeInLink).toEqual([{ field: "offer_code", contacts: [{ id: "c1", name: "Person 1" }] }]);
    expect(mergeGaps([email({ body: "Code: {{offer_code|none}}" })], audience.slice(0, 1), v).fallback).toEqual(["offer_code"]);
  });

  it("warns on values matching nobody and on one value shared by two emails; a value outside a link may have a space", () => {
    const v = values("offer_code", { "p0@x.test": "SAME", "p1@x.test": "SAME", "gone@x.test": "Z9" });
    const gaps = mergeGaps([email()], people(2), v);
    expect(gaps.unmatched).toEqual([{ field: "offer_code", count: 1 }]);
    expect(gaps.duplicates).toEqual([{ field: "offer_code", emails: 2 }]);
    expect(mergeGaps([email({ body: "Code: {{offer_code}}" })], people(1), values("offer_code", { "p0@x.test": "A B" })).unsafeInLink).toEqual([]);
  });

  it("matches on the lower-cased address and ignores fields the steps do not use", () => {
    const gaps = mergeGaps([email()], [{ id: "ada", name: "Ada", emails: ["Ada@Acme.Test"] }], new Map([["offer_code", new Map([["ada@acme.test", "X1"]])], ["unused", new Map()]]));
    expect(gaps).toMatchObject({ used: ["offer_code"], missing: [], unsafeInLink: [] });
  });
});

describe("renderGaps (the send guard)", () => {
  it("reports any token left in subject, text, html or template variables, and an unsafe link value", () => {
    const step = email();
    expect(renderGaps(["Hi", "code=SCHTEST01", ""], step, { offer_code: "SCHTEST01" })).toEqual([]);
    expect(renderGaps(["Hi", "code={{offer_code}}", ""], step, undefined)).toEqual(["{{offer_code}}"]);
    expect(renderGaps(["{{ Offer_Code }}"], step, {})).toEqual(["{{offer_code}}"]);
    expect(renderGaps(["code=A B"], step, { offer_code: "A B" })).toEqual(["{{offer_code}} (not safe in a link)"]);
  });
});

const ownOk = { ok: true as const, senderKey: "own", identity: null, fromName: "Partners in Biz", replyTo: null };
function facts(over: Partial<PreflightFacts> = {}): PreflightFacts {
  return {
    campaign: { name: "Velox", delivery: "email", clientKind: null, clientRef: null, clientName: null },
    steps: [email()], email: ownOk, emailHealth: { status: "ok", detail: "", checkedAt: null }, mailboxOn: true, linkProblem: null, oneClick: true,
    channels: {}, audience: null, liveLinks: null, ...over,
  };
}
const found = (result: ReturnType<typeof evaluatePreflight>) => Object.fromEntries([...result.errors, ...result.warnings].map((f) => [f.code, f]));

describe("preflight: a campaign's own fields", () => {
  it("a declared field is not unfilled; an undeclared one, a typo and a digit key still are", () => {
    expect(unfilledPlaceholders(email(), ["offer_code"])).toEqual([]);
    expect(unfilledPlaceholders(email())).toEqual(["{{offer_code}}"]);
    expect(unfilledPlaceholders(email({ body: "{{offer_cod}} {{code1}}" }), ["offer_code"])).toEqual(["{{offer_cod}}", "{{code1}}"]);
    expect(unfilledPlaceholders(email({ body: "x", templateVars: ["{{promo}}"] }), [])).toEqual(["{{promo}}"]);
    const declared = found(evaluatePreflight(facts({ merge: { values: values("offer_code", { "p0@x.test": "A1" }), contacts: people(1) } })));
    expect(declared["unfilled-placeholder"]).toBeUndefined();
    // The known-fields list names the declared field.
    const typo = found(evaluatePreflight(facts({ steps: [email({ body: "{{offer_cod}}" })], merge: { values: values("offer_code", {}), contacts: null } })));
    expect(typo["unfilled-placeholder"]!.message).toContain("offer_code");
  });

  it("merge-missing names the count and the first ten; merge-unsafe-in-link; merge-fallback", () => {
    const audience = people(13);
    const result = found(evaluatePreflight(facts({ merge: { values: values("offer_code", { "p0@x.test": "A1", "p1@x.test": "A B" }), contacts: audience } })));
    expect(result["merge-missing"]).toMatchObject({ level: "error" });
    expect(result["merge-missing"]!.message).toContain("11 contacts");
    expect(result["merge-missing"]!.message).toContain("Person 2, Person 3");
    expect(result["merge-missing"]!.message).toContain("and 1 more");
    expect(result["merge-missing"]!.fix).toContain("contactIds");
    expect(result["merge-unsafe-in-link"]!.message).toContain("Person 1");
    const fallback = found(evaluatePreflight(facts({ steps: [email({ body: "{{offer_code|x}}" })], merge: { values: values("offer_code", { "p0@x.test": "A1" }), contacts: people(1) } })));
    expect(fallback["merge-fallback"]).toMatchObject({ level: "error" });
  });

  it("warns merge-unmatched and merge-duplicate-value; checks a field used only in templateVars", () => {
    const result = found(evaluatePreflight(facts({ merge: { values: values("offer_code", { "p0@x.test": "A1", "x@y.test": "A1" }), contacts: people(1) } })));
    expect(result["merge-unmatched"]).toMatchObject({ level: "warning" });
    expect(result["merge-duplicate-value"]).toMatchObject({ level: "warning" });
    expect(JSON.stringify(result)).not.toContain("\"A1\"");
    const wa = email({ channel: "whatsapp", subject: "", body: "x", templateRef: "HX0123456789abcdef0123456789abcdef", templateVars: ["{{offer_code}}"] });
    expect(found(evaluatePreflight(facts({ steps: [wa], merge: { values: values("offer_code", {}), contacts: people(1) } })))["merge-missing"]).toBeTruthy();
  });

  it("a templated link gets no link warning and is never fetched", async () => {
    const result = found(evaluatePreflight(facts({ merge: { values: values("offer_code", { "p0@x.test": "A1" }), contacts: people(1) } })));
    expect(Object.keys(result).filter((code) => /link/.test(code) && code !== "merge-unsafe-in-link")).toEqual([]);
    const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await checkLinks({ logger: { warn: () => undefined } } as never, [REDEEM, "https://apps.apple.com/redeem?code={{ offer_code }}"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
