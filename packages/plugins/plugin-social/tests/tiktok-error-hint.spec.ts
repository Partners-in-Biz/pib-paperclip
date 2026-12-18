import { describe, expect, it } from "vitest";
import { ProviderHttpError } from "../src/oauth/http.js";

const body = (code: string) =>
  JSON.stringify({
    error: { code, message: "Please review our integration guidelines at https://developers.tiktok.com/doc/content-sharing-guidelines/", log_id: "202612181200ABC" },
  });

describe("TikTok publish errors", () => {
  it("shows the code and the private-account hint on the init 403", () => {
    const err = new ProviderHttpError(403, body("unaudited_client_can_only_post_to_private_accounts"), "TikTok publish init");
    expect(err.message).toContain("unaudited_client_can_only_post_to_private_accounts: Please review our integration guidelines");
    expect(err.message).toContain("Private account");
    expect(err.message).toContain("(HTTP 403)");
    expect(err.retryable).toBe(false);
    expect(err.tokenInvalid).toBe(false);
  });

  it.each(["privacy_level_option_mismatch", "spam_risk_too_many_posts", "reached_active_user_cap"])("hints %s", (code) => {
    const err = new ProviderHttpError(403, body(code), "TikTok publish init");
    expect(err.message).toContain(`${code}: `);
    expect(err.message).toContain("Hint:");
    expect(err.retryable).toBe(false);
  });

  it("keeps the code but adds no hint for unknown TikTok codes, and leaves Meta text alone", () => {
    expect(new ProviderHttpError(400, body("url_ownership_unverified")).message).not.toContain("Hint:");
    const meta = JSON.stringify({ error: { message: "Invalid parameter", code: 100 } });
    expect(new ProviderHttpError(400, meta, "Meta").message).toBe("Meta: Invalid parameter (HTTP 400)");
  });
});
