/** PAR-16197 T6: yelp as a profile host, the review-profile finding (template version 5 only) and the ChatGPT Business closing rule. */
import { describe, expect, it } from "vitest";
import { entityFindings, profileKind, type EntityResult } from "../src/checks/geo.js";
import { evidenceBlocker } from "../src/engine/guards.js";
import { GEO_TASK_KEYS, GEO_TASKS } from "../src/templates/geo.js";
import { PLAYBOOKS } from "../src/templates/playbooks.js";

const entity = (sameAs: string[]): EntityResult => ({ found: true, types: ["Organization"], id: "https://acme.co.za/#org", name: "Acme", sameAs, phone: "+27 21 555 0100", score: 100, checks: [] });
const REVIEW = /No review-platform profile in sameAs/;

describe("review profiles", () => {
  it("recognises yelp and keeps the other hosts", () => {
    expect(profileKind("https://www.yelp.com/biz/acme-cape-town")).toBe("yelp");
    expect(profileKind("https://www.yelp.co.uk/biz/acme")).toBe("yelp");
    expect(profileKind("https://www.trustpilot.com/review/acme.co.za")).toBe("trustpilot");
    expect(profileKind("https://hellopeter.com/acme")).toBe("hellopeter");
    expect(profileKind("https://example.com/yelp")).toBe("other");
  });

  it("raises the missing review-profile finding on template version 5 only", () => {
    const social = entity(["https://www.linkedin.com/company/acme", "https://www.facebook.com/acme", "https://www.instagram.com/acme"]);
    expect(entityFindings(social, "https://acme.co.za/", 5).some((f) => REVIEW.test(f.finding))).toBe(true);
    expect(entityFindings(social, "https://acme.co.za/", 6).some((f) => REVIEW.test(f.finding))).toBe(true);
    expect(entityFindings(social, "https://acme.co.za/", 4).some((f) => REVIEW.test(f.finding))).toBe(false);
    expect(entityFindings(social, "https://acme.co.za/").some((f) => REVIEW.test(f.finding))).toBe(false);
    for (const host of ["https://www.yelp.com/biz/acme", "https://www.trustpilot.com/review/acme.co.za", "https://hellopeter.com/acme"]) {
      expect(entityFindings(entity([host]), "https://acme.co.za/", 5).some((f) => REVIEW.test(f.finding))).toBe(false);
    }
    const finding = entityFindings(social, "https://acme.co.za/", 5).find((f) => REVIEW.test(f.finding));
    expect(finding).toMatchObject({ category: "geo", severity: "low" });
  });
});

describe("the two new GEO tasks", () => {
  it("are in the add-on with a playbook each, and the add-on has 13 tasks", () => {
    expect(GEO_TASKS).toHaveLength(13);
    for (const key of ["w1-geo-chatgpt-business", "w2-geo-review-profiles"]) {
      expect(GEO_TASK_KEYS).toContain(key);
      expect(PLAYBOOKS[key], key).toBeDefined();
    }
  });

  it("the ChatGPT Business task closes only on 'claimed' or 'not available for this listing or country'", () => {
    const key = "w1-geo-chatgpt-business";
    expect(evidenceBlocker(key, "The listing is claimed by the owner: https://example.com/x")).toBeNull();
    expect(evidenceBlocker(key, "ChatGPT Business is not available for this listing or country (checked the help page).")).toBeNull();
    expect(evidenceBlocker(key, "Looked into it, nothing to report")).toMatch(/claimed/);
    expect(evidenceBlocker("w1-geo-entity", "anything")).toBeNull();
  });
});
