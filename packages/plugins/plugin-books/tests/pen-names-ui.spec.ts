import { describe, expect, it } from "vitest";
import { initials, penNameErrorText, penNameHref } from "../src/ui/PenNames.js";

describe("pen-name UI helpers", () => {
  it("turns name_taken into a sentence with the next step", () => {
    expect(penNameErrorText(new Error("name_taken: Another active pen name in this company already uses this name."))).toMatch(/archive the other one/);
  });
  it("strips other stable codes and keeps unknown text", () => {
    expect(penNameErrorText(new Error("invalid_value: websiteUrl must be an http(s) URL."))).toBe("websiteUrl must be an http(s) URL.");
    expect(penNameErrorText("boom")).toBe("boom");
  });
  it("makes initials and the profile link", () => {
    expect(initials("Mara Quill")).toBe("MQ");
    expect(initials("  cher ")).toBe("C");
    expect(initials("Jean Claude Van Damme")).toBe("JD");
    expect(penNameHref("a b")).toBe("/books?penName=a%20b");
  });
});
