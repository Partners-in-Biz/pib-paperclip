import { describe, expect, it } from "vitest";
import { errorMessage, errorText } from "../src/ui/error-text.js";

describe("errorText (PAR-15051 M1)", () => {
  it("reads the host bridge's plain { code, message } object, not only an Error", () => {
    expect(errorText({ code: "WORKER_ERROR", message: "xAI answered 413" })).toBe("WORKER_ERROR: xAI answered 413");
    expect(errorText({ code: "TIMEOUT", message: "TIMEOUT: worker did not answer" })).toBe("TIMEOUT: worker did not answer");
    expect(errorText(new Error("Paperclip answered 502"))).toBe("Paperclip answered 502");
    expect(errorText("plain words")).toBe("plain words");
  });
  it("falls back only when there is no message", () => {
    expect(errorText(null)).toBe("unknown error");
    expect(errorText({ code: "UNKNOWN" })).toBe("unknown error");
    expect(errorText(new Error(""))).toBe("unknown error");
    expect(errorText(undefined, "Could not reconnect.")).toBe("Could not reconnect.");
  });
  it("clips to 160 characters, and can leave the code out", () => {
    expect(errorText({ message: "x".repeat(400) })).toHaveLength(160);
    expect(errorMessage({ code: "WORKER_ERROR", message: "Voice is off" }, false)).toBe("Voice is off");
  });
});
