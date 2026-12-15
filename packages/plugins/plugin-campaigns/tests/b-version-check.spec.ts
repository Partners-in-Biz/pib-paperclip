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
  it("flags added and removed items", () => {
    expect(kinds({ ...A, body: `${A.body} Only 5 left.` })).toEqual(["number"]);
    expect(kinds({ ...A, body: `${A.body} Also https://other.com/x` })).toEqual(["link"]);
    expect(kinds({ ...A, body: A.body.replace(" before 15 March 2027", "") })).toEqual(["date"]);
    expect(kinds({ ...A, body: A.body.replace(" for R1,200", "") })).toEqual(["amount"]);
    expect(kinds({ ...A, body: A.body.replace("join 150 members", "join us") })).toEqual(["number"]);
  });
  it("reports removed and added values", () => {
    const d = checkBVersion(A, { ...A, body: A.body.replace("150", "200") }).differences[0];
    expect(d).toEqual({ kind: "number", removed: ["150"], added: ["200"] });
  });
});
