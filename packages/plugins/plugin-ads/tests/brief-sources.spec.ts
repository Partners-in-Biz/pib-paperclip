/** The source rules (PAR-22251): what a source must have, who may add which link, and what is never kept. */
import { describe, expect, it } from "vitest";
import { NOTE_MAX, classifyLink, sourceFrom } from "../src/brief-sources.js";
import { ADS_TOOLS } from "../src/tools.js";

const TODAY = "2026-10-15";
const checked = (extra: Record<string, unknown> = {}) => ({ type: "buyer_question", state: "checked", claim: "Buyers ask how long it takes.", link: "https://example.com/faq", seenOn: "2026-10-14", ...extra });
const notChecked = (extra: Record<string, unknown> = {}) => ({ type: "buyer_question", state: "not_checked", reason: "The page asks for a login.", ...extra });
const asAgent = (raw: unknown) => sourceFrom(raw, { byPerson: false, today: TODAY });
const asPerson = (raw: unknown) => sourceFrom(raw, { byPerson: true, today: TODAY });

describe("a checked source", () => {
  it("is taken with an https link and the day it was seen", () => {
    expect(asAgent(checked())).toEqual({ type: "buyer_question", state: "checked", claim: "Buyers ask how long it takes.", note: null, link: "https://example.com/faq", seenOn: "2026-10-14", reason: null });
  });

  it.each([
    ["no link", { link: undefined }, /needs an https link/],
    ["an http link", { link: "http://example.com" }, /must start with https/],
    ["not a link", { link: "example" }, /not a web address/],
    ["a login in the link", { link: "https://me:pw@example.com" }, /must not carry a login/],
    ["no seen-on date", { seenOn: undefined }, /needs seenOn/],
    ["a date that is none", { seenOn: "2026-02-31" }, /YYYY-MM-DD/],
    ["a date to come", { seenOn: "2026-10-16" }, /in the future/],
    ["nothing it shows", { claim: undefined }, /needs a claim or a note/],
    ["a reason", { reason: "x" }, /reason is for a not_checked/],
  ])("is refused with %s", (_name, extra, message) => {
    for (const add of [asAgent, asPerson]) expect(() => add(checked(extra))).toThrow(message);
  });
});

describe("a not_checked source", () => {
  it("is taken with a reason, with or without a link", () => {
    expect(asAgent(notChecked())).toMatchObject({ state: "not_checked", reason: "The page asks for a login.", claim: null, note: null, link: null, seenOn: null });
    expect(asAgent(notChecked({ link: "https://example.com/" })).link).toBe("https://example.com/");
  });

  it.each([
    ["no reason", { reason: undefined }, /needs a reason/],
    ["a claim", { claim: "It converts well." }, /cannot carry a claim/],
    ["a note", { note: "It converts well." }, /cannot carry a claim or a note/],
    ["a seen-on date", { seenOn: TODAY }, /no seenOn/],
  ])("is refused with %s", (_name, extra, message) => {
    for (const add of [asAgent, asPerson]) expect(() => add(notChecked(extra))).toThrow(message);
  });
});

describe("who may add which link", () => {
  const PERSON_ONLY = [
    "https://www.facebook.com/ads/library/?id=1",
    "https://m.facebook.com/ads/library?q=x",
    "https://web.facebook.com//ads/library/",
    "https://www.facebook.com/%61ds/library/?id=1",
    "https://www.facebook.com/ads/archive/render_ad/?id=1",
    "https://graph.facebook.com/v21.0/ads_archive?q=x",
    "https://web.archive.org/web/2026/https://www.facebook.com/ads/library/?id=1",
    "https://www.hellopeter.com/acme",
    "https://HELLOPETER.com./acme",
    "https://www-hellopeter-com.translate.goog/acme",
    "https://www.google.com/maps/place/Acme",
    "https://www.google.co.za/maps/place/Acme",
    "https://maps.google.com/?cid=1",
    "https://maps.app.goo.gl/abc",
    "https://goo.gl/maps/abc",
    "https://g.page/acme",
    "https://www.google.com/url?q=https%3A%2F%2Fwww.hellopeter.com%2Facme",
  ];
  const REDDIT = ["https://www.reddit.com/r/x", "https://old.reddit.com/r/x", "https://redd.it/abc", "https://REDDIT.com./r/x", "https://web.archive.org/web/2026/https://www.reddit.com/r/x", "https://www.google.com/url?q=https%253A%252F%252Freddit.com%252Fr%252Fx", "https://www-reddit-com.translate.goog/r/x"];
  const OPEN = ["https://www.facebook.com/acme", "https://www.google.com/search?q=acme", "https://example.com/maps", "https://notreddit.com/", "https://myhellopeter.com.example.org/", "https://example.com/ads/library"];

  it.each(PERSON_ONLY)("%s: a person yes, an agent no, whatever the state", (link) => {
    expect(() => asAgent(checked({ link }))).toThrow(/added by a signed-in person/);
    expect(() => asAgent(notChecked({ link }))).toThrow(/added by a signed-in person/);
    expect(asPerson(checked({ link })).link).toMatch(/^https:/);
  });

  it.each(REDDIT)("%s: refused for everyone", (link) => {
    for (const add of [asAgent, asPerson]) {
      expect(() => add(checked({ link }))).toThrow(/Reddit links cannot be a source/);
      expect(() => add(notChecked({ link }))).toThrow(/Reddit links cannot be a source/);
    }
  });

  it.each(OPEN)("%s: open to an agent", (link) => {
    expect(classifyLink(new URL(link))).toBe("open");
  });

  it.each(["https://bit.ly/abc", "https://g.co/kgs/abc123", "https://G.CO./maps/x", "https://www.google.com/url?q=https%3A%2F%2Fg.co%2Fkgs%2Fabc123"])("%s: a shortened address is refused for everyone", (link) => {
    for (const add of [asAgent, asPerson]) expect(() => add(checked({ link }))).toThrow(/shortened address/);
  });

  it.each(["reddit.com/r/acme says it is slow", "See old.Reddit.com for more", "hellopeter.com/acme", "(hellopeter.com)", "facebook.com/ads/library/?id=1", "maps.google.co.za has it", "google.com/maps/place/Acme", "g.co/kgs/abc", "from bit.ly", "hellopeter%2Ecom/acme", "example.com/faq"])("an address without https:// is refused in every text: %s", (text) => {
    for (const add of [asAgent, asPerson]) {
      for (const key of ["claim", "note"]) expect(() => add(checked({ [key]: text })), key).toThrow(/Leave web addresses out/);
      expect(() => add(notChecked({ reason: text }))).toThrow(/Leave web addresses out/);
    }
  });

  it.each(["Costs R1.5m and/or 24/7 support, e.g. on site.", "Buyers compare Acme.co.za with Reddit reviews.", "Slow on Hellopeter, 50% off at best.com", "Setup takes 2.5 days.It is quick."])("ordinary text is taken: %s", (text) => {
    expect(asAgent(checked({ claim: text, note: text }))).toMatchObject({ claim: text, note: text });
    expect(asAgent(notChecked({ reason: text })).reason).toBe(text);
  });

  it.each(["https://example.com/?ref=pinterest.com", "https://web.archive.org/web/2026/https://microsoft.com/x", "https://example.com/logo.g.cost"])("%s: a name that only ends like a shortener stays open", (link) => {
    expect(classifyLink(new URL(link))).toBe("open");
  });

  it("a link cannot hide in the text", () => {
    for (const key of ["claim", "note"]) expect(() => asAgent(checked({ [key]: "See https://www.hellopeter.com/acme" }))).toThrow(/Leave web addresses out/);
    expect(() => asAgent(notChecked({ reason: "Blocked: www.reddit.com/r/x" }))).toThrow(/Leave web addresses out/);
  });
});

describe("a competitor ad", () => {
  const ad = (extra: Record<string, unknown> = {}) => checked({ type: "competitor_ad", claim: undefined, note: "Leads with a free trial.", ...extra });

  it("is a note of 500 characters at most", () => {
    expect(asAgent(ad({ note: "a".repeat(NOTE_MAX) })).note).toHaveLength(500);
    for (const add of [asAgent, asPerson]) expect(() => add(ad({ note: "a".repeat(501) }))).toThrow(/500 characters at most/);
    expect(() => asAgent(ad({ note: undefined }))).toThrow(/needs a note/);
    expect(() => asAgent(ad({ claim: "a longer copy of their ad" }))).toThrow(/not a claim/);
  });

  it("has no field for ad text, a screenshot or a username", () => {
    for (const key of ["adText", "text", "screenshot", "imageUrl", "username", "author"]) {
      for (const add of [asAgent, asPerson]) expect(() => add(ad({ [key]: "x" })), key).toThrow(/has no field/);
    }
    const create = ADS_TOOLS.find((t) => t.name === "create-ad-brief")!.parametersSchema as { properties: { sources: { items: { properties: object; additionalProperties: boolean } } } };
    expect(Object.keys(create.properties.sources.items.properties).sort()).toEqual(["claim", "link", "note", "reason", "seenOn", "state", "type"]);
    expect(create.properties.sources.items.additionalProperties).toBe(false);
  });
});

it("a schema-checking caller can clear the event: the enum takes null too", () => {
  const update = ADS_TOOLS.find((tool) => tool.name === "update-ad-brief")!.parametersSchema as { properties: Record<string, { type: unknown; enum?: unknown[] }> };
  expect(update.properties.event!.type).toEqual(["string", "null"]);
  expect(update.properties.event!.enum).toEqual(["LEAD", "COMPLETE_REGISTRATION", "CONTACT", "SCHEDULE", "SUBMIT_APPLICATION", "PURCHASE", null]);
});
