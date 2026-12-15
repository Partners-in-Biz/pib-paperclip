import { describe, expect, it } from "vitest";
import { checkBVersion, type BVersionContent } from "../src/b-version-check.js";

const A: BVersionContent = {
  subject: "Your plan, 20% off",
  body: "Hi, join 150 members for R1,200 before 15 March 2027. Book at https://example.com/book today.",
  fromName: "Peet",
  fromEmail: "peet@example.com",
  replyTo: null,
};
const kinds = (b: BVersionContent) => checkBVersion(A, b).differences.map((d) => d.kind);

describe("checkBVersion", () => {
  it("passes a plain wording change", () => {
    const r = checkBVersion(A, { ...A, subject: "Your plan, 20% off", body: "Hello! Come along with 150 members for R1,200 before 15 March 2027. Book at https://example.com/book now." });
    expect(r).toEqual({ needsPerson: false, differences: [] });
  });
  it("passes identical content", () => expect(checkBVersion(A, A).needsPerson).toBe(false));
  it("flags a changed number", () => expect(kinds({ ...A, body: A.body.replace("150", "200") })).toEqual(["number"]));
  it("flags a changed number in the subject", () => expect(kinds({ ...A, subject: "Your plan, 25% off" })).toEqual(["number"]));
  it("flags a changed amount", () => expect(kinds({ ...A, body: A.body.replace("R1,200", "R999") })).toEqual(["amount"]));
  it("flags a changed date", () => expect(kinds({ ...A, body: A.body.replace("15 March 2027", "20 March 2027") })).toEqual(["date"]));
  it("flags a changed link", () => expect(kinds({ ...A, body: A.body.replace("/book", "/offer") })).toEqual(["link"]));
  it("flags a changed sender field", () => {
    expect(kinds({ ...A, fromName: "Sales" })).toEqual(["sender"]);
    expect(kinds({ ...A, replyTo: "x@example.com" })).toEqual(["sender"]);
  });
  it.each([
    ["number", "changed", (b: BVersionContent) => ({ ...b, body: b.body.replace("150", "200") })],
    ["number", "added", (b: BVersionContent) => ({ ...b, body: `${b.body} Only 5 left.` })],
    ["number", "removed", (b: BVersionContent) => ({ ...b, body: b.body.replace("join 150 members", "join us") })],
    ["amount", "changed", (b: BVersionContent) => ({ ...b, body: b.body.replace("R1,200", "R999") })],
    ["amount", "added", (b: BVersionContent) => ({ ...b, body: `${b.body} Fee $50.` })],
    ["amount", "removed", (b: BVersionContent) => ({ ...b, body: b.body.replace(" for R1,200", "") })],
    ["date", "changed", (b: BVersionContent) => ({ ...b, body: b.body.replace("15 March 2027", "20 March 2027") })],
    ["date", "added", (b: BVersionContent) => ({ ...b, body: `${b.body} Ends 2027-04-01.` })],
    ["date", "removed", (b: BVersionContent) => ({ ...b, body: b.body.replace(" before 15 March 2027", "") })],
    ["link", "changed", (b: BVersionContent) => ({ ...b, body: b.body.replace("/book", "/offer") })],
    ["link", "added", (b: BVersionContent) => ({ ...b, body: `${b.body} Also https://other.com/x` })],
    ["link", "removed", (b: BVersionContent) => ({ ...b, body: b.body.replace("Book at https://example.com/book today.", "Book today.") })],
    ["sender", "changed", (b: BVersionContent) => ({ ...b, fromName: "Sales" })],
    ["sender", "added", (b: BVersionContent) => ({ ...b, replyTo: "x@example.com" })],
    ["sender", "removed", (b: BVersionContent) => ({ ...b, fromName: null })],
  ])("flags %s %s", (kind, _how, mutate) => {
    const r = checkBVersion(A, mutate(A));
    expect(r.needsPerson).toBe(true);
    expect(r.differences.map((d) => d.kind)).toContain(kind);
  });
  it("flags a changed mailto link or email address", () => {
    const a = { ...A, body: "Write to mailto:sales@example.com now." };
    expect(checkBVersion(a, { ...a, body: "Write to mailto:billing@example.com now." }).differences.map((d) => d.kind)).toEqual(["link"]);
    const b = { ...A, body: "Write to sales@example.com now." };
    expect(checkBVersion(b, { ...b, body: "Write to billing@example.com now." }).needsPerson).toBe(true);
  });
  it("flags a changed relative href", () => {
    const a = { ...A, body: '<a href="/pricing">See</a>' };
    expect(checkBVersion(a, { ...a, body: "<a href='/free'>See</a>" }).differences.map((d) => d.kind)).toEqual(["link"]);
    expect(checkBVersion(a, { ...a, body: '<a href="/pricing">Look</a>' }).needsPerson).toBe(false);
  });
  it("reports removed and added values", () => {
    const d = checkBVersion(A, { ...A, body: A.body.replace("150", "200") }).differences[0];
    expect(d).toEqual({ kind: "number", removed: ["150"], added: ["200"] });
  });
});
