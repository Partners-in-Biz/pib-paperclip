import type { JsonSchema } from "@paperclipai/plugin-sdk";
import { secretField } from "@partnersinbiz/pib-plugin-kit";

/** T6a: the secret only. T6b adds the projects with `live` enabled and their profiles (owner-set, never in the repo). */
export const instanceConfigSchema: JsonSchema = {
  type: "object",
  title: "Live Build View settings",
  description: "Save these once per company. Nothing starts until the gateway is released (Stage A).",
  properties: {
    signingKey: secretField(
      "Preview signing key",
      "Store it as a Paperclip secret. The worker signs preview tokens with it; the gateway holds the same value in its EnvironmentFile.",
    ),
  },
};
