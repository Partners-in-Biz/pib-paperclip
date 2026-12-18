import { describe, expect, it } from "vitest";
import { outreachVerdict, regimeFor, type EmailConsentRow, type OutreachVerdictInput } from "../src/outreach-verdict.js";

const row = (over: Partial<EmailConsentRow> = {}): EmailConsentRow => ({ channel: "email", granted: true, basis: "consent", source: "form", evidence: "Ticked the box on the signup form, 2026-12-01", ...over });
const input = (over: Partial<OutreachVerdictInput> = {}): OutreachVerdictInput => ({
  country: "GB", entityType: "company", claimedBasis: null, emails: ["a@acme.example"], phones: [], consent: null, existingCustomer: false, ...over,
});

type Case = { name: string; over: Partial<OutreachVerdictInput>; allowed: boolean; reason: string | null; basis?: string | null };

// regime x basis x entity type, no ZA signal. Basis: none, claimed legitimate interest, claimed consent (a claim only),
// a valid consent row, an import-sourced row, an existing customer.
const countries: Array<[string, string]> = [["ZA", "consent_required"], ["GB", "corporate_only"], ["US", "opt_out"], ["DE", "blocked"], ["AT", "blocked"], ["CH", "blocked"], ["FR", "blocked"], ["JP", "blocked"]];
const entities = ["company", "sole_trader", "unknown", null];

function expected(country: string, regime: string, entity: string | null, basis: string): { allowed: boolean; reason: string | null } {
  if (regime === "blocked") return { allowed: false, reason: "country_blocked" };
  const consented = basis === "consent_row";
  const customer = basis === "customer";
  if (consented || customer) return { allowed: true, reason: null };
  if (regime === "consent_required") return { allowed: false, reason: "needs_consent" };
  if (regime === "corporate_only" && entity !== "company") return { allowed: false, reason: "needs_consent" };
  return basis === "li" ? { allowed: true, reason: null } : { allowed: false, reason: "no_basis" };
}

describe("outreachVerdict: every regime x basis x entity type", () => {
  for (const [country, regime] of countries) {
    for (const entity of entities) {
      for (const basis of ["none", "li", "claimed_consent", "consent_row", "import_row", "customer"]) {
        it(`${country} (${regime}) ${entity ?? "no entity"} with ${basis}`, () => {
          const v = outreachVerdict(input({
            country, entityType: entity,
            claimedBasis: basis === "li" ? "legitimate_interest" : basis === "claimed_consent" ? "consent" : null,
            consent: basis === "consent_row" ? row() : basis === "import_row" ? row({ source: "import" }) : null,
            existingCustomer: basis === "customer",
          }));
          const want = expected(country, regime, entity, basis);
          expect({ allowed: v.allowed, reason: v.reason }).toEqual(want);
          expect(v.regime).toBe(regime);
          expect(v.country).toBe(country);
          expect(v.allowed).toBe(v.basis !== null);
        });
      }
    }
  }
});

describe("outreachVerdict: no country, defaults, overrides", () => {
  it("no or unreadable country is blocked with unknown_country, whatever the basis", () => {
    for (const country of [null, "", "  ", "Germany", "G"]) {
      const v = outreachVerdict(input({ country, consent: row(), existingCustomer: true, claimedBasis: "legitimate_interest" }));
      expect(v).toMatchObject({ allowed: false, reason: "unknown_country", country: null });
    }
  });
  it("DE never passes on legitimate interest, nor on consent or the customer route", () => {
    expect(outreachVerdict(input({ country: "de", claimedBasis: "legitimate_interest" })).reason).toBe("country_blocked");
    expect(outreachVerdict(input({ country: "DE", consent: row(), existingCustomer: true })).reason).toBe("country_blocked");
  });
  it("an owner row overrides the default, but never opens DE, AT or CH", () => {
    expect(regimeFor("FR", { FR: "opt_out" })).toBe("opt_out");
    expect(regimeFor("GB", { GB: "blocked" })).toBe("blocked");
    expect(regimeFor("ZA", { ZA: "opt_out" })).toBe("opt_out");
    for (const c of ["DE", "AT", "CH"]) expect(regimeFor(c, { [c]: "opt_out" })).toBe("blocked");
    expect(outreachVerdict(input({ country: "DE", claimedBasis: "legitimate_interest", overrides: { DE: "opt_out" } })).allowed).toBe(false);
    expect(outreachVerdict(input({ country: "FR", claimedBasis: "legitimate_interest", overrides: { FR: "opt_out" } })).allowed).toBe(true);
  });
  it("an unknown regime value in the overrides is ignored", () => {
    expect(regimeFor("US", { US: "anything" as never })).toBe("opt_out");
  });
});

describe("outreachVerdict: a ZA signal forces ZA rules (B4)", () => {
  const signals: Array<[string, Partial<OutreachVerdictInput>]> = [
    ["a .co.za email", { emails: ["a@firm.co.za"] }],
    ["a .org.za email", { emails: ["a@firm.org.za"] }],
    ["a +27 phone", { phones: ["+27 82 123 4567"] }],
    ["a 0027 phone", { phones: ["0027821234567"] }],
    ["a .co.za company domain", { companyDomain: "firm.co.za" }],
    ["company country ZA", { companyCountry: "za" }],
  ];
  for (const [name, over] of signals) {
    for (const declared of ["GB", "US", "DE", null]) {
      it(`${name}, declared ${declared ?? "nothing"}: ZA rules, so legitimate interest is not enough`, () => {
        const v = outreachVerdict(input({ country: declared, claimedBasis: "legitimate_interest", ...over }));
        expect(v).toMatchObject({ allowed: false, reason: "needs_consent", country: "ZA", regime: "consent_required" });
        expect(v.zaOverride).toBe(declared !== "ZA");
      });
    }
    it(`${name}: a valid consent row passes under ZA rules`, () => {
      expect(outreachVerdict(input({ country: "GB", consent: row(), ...over }))).toMatchObject({ allowed: true, basis: "consent", country: "ZA", zaOverride: true });
    });
  }
  it("declared ZA is not an override", () => {
    expect(outreachVerdict(input({ country: "ZA", emails: ["a@firm.co.za"] })).zaOverride).toBe(false);
  });
  it("a look-alike is not a ZA signal", () => {
    const v = outreachVerdict(input({ emails: ["a@zaza.com", "b@co.za.example.com"], phones: ["+44 7700 900123", "+270 not"] .slice(0, 1) }));
    expect(v.country).toBe("GB");
  });
  it("a GB sole trader or unknown entity stays blocked without consent", () => {
    for (const entityType of ["sole_trader", "unknown", null, "partnership"]) {
      expect(outreachVerdict(input({ entityType, claimedBasis: "legitimate_interest" })).reason).toBe("needs_consent");
    }
  });
});

describe("outreachVerdict: only an evidenced form or reply row is consent (B4)", () => {
  const bad: Array<[string, Partial<EmailConsentRow>]> = [
    ["source import", { source: "import" }], ["source manual", { source: "manual" }], ["source api", { source: "api" }], ["no source", { source: null }],
    ["no evidence", { evidence: null }], ["blank evidence", { evidence: "   " }], ["not granted", { granted: false }],
    ["an sms row", { channel: "sms" }], ["basis contract", { basis: "contract" }],
  ];
  for (const [name, over] of bad) {
    it(`ZA: a row with ${name} is not consent`, () => {
      expect(outreachVerdict(input({ country: "ZA", consent: row(over) })).reason).toBe("needs_consent");
    });
  }
  it("custom.lawful_basis=consent without a row fails", () => {
    expect(outreachVerdict(input({ country: "ZA", claimedBasis: "consent", consent: null })).reason).toBe("needs_consent");
  });
  for (const source of ["form", "reply"]) {
    it(`ZA: a ${source} row with evidence passes`, () => {
      expect(outreachVerdict(input({ country: "ZA", consent: row({ source }) }))).toMatchObject({ allowed: true, basis: "consent" });
    });
  }
});
