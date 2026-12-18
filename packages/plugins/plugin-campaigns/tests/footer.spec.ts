import { describe, expect, it } from "vitest";
import { emailFooter } from "../src/links.js";

const link = "https://app.example.test/u/abc?x=1&y=2";
const full = { senderName: "AHS Law", postalAddress: "12 Long St,\n Cape Town, 8001", source: "Companies House register <public>" };

describe("emailFooter (W1-08)", () => {
  it("with a link: text and HTML name us, our address and where we got the details", () => {
    const footer = emailFooter({ ...full, link });
    expect(footer.text).toMatchInlineSnapshot(`
      "

      --
      You are getting this email from AHS Law. Our address: 12 Long St, Cape Town, 8001. We got your details from: Companies House register <public>. To stop getting these emails, unsubscribe here: https://app.example.test/u/abc?x=1&y=2 or reply STOP."
    `);
    expect(footer.html).toMatchInlineSnapshot(
      `"<hr><p style="font-size:12px;color:#666666">You are getting this email from AHS Law. Our address: 12 Long St, Cape Town, 8001. We got your details from: Companies House register &lt;public&gt;. To stop getting these emails, <a href="https://app.example.test/u/abc?x=1&amp;y=2">unsubscribe here</a> or reply STOP.</p>"`,
    );
  });
  it("without a link: reply STOP", () => {
    const footer = emailFooter({ ...full, link: null });
    expect(footer.text).toMatchInlineSnapshot(`
      "

      --
      You are getting this email from AHS Law. Our address: 12 Long St, Cape Town, 8001. We got your details from: Companies House register <public>. To stop getting these emails, reply STOP."
    `);
    expect(footer.html).toMatchInlineSnapshot(
      `"<hr><p style="font-size:12px;color:#666666">You are getting this email from AHS Law. Our address: 12 Long St, Cape Town, 8001. We got your details from: Companies House register &lt;public&gt;. To stop getting these emails, reply STOP.</p>"`,
    );
  });
  it("with neither address nor source it is the footer it always was", () => {
    expect(emailFooter({ senderName: "Acme", link: null }).text).toBe("\n\n--\nYou are getting this email from Acme. To stop getting these emails, reply STOP.");
  });
});
