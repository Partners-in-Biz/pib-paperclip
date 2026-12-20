import type { JsonSchema } from "@paperclipai/plugin-sdk";
import { secretField } from "@partnersinbiz/pib-plugin-kit";
import { projectsConfigField } from "./worker/config.js";

/** The signing key and the projects with `live` enabled, each with its profile (owner-set, never in the repo). */
export const instanceConfigSchema: JsonSchema = {
  type: "object",
  title: "Live Build View settings",
  description: "Save these once per company. Nothing starts until the gateway is released (Stage A).",
  properties: {
    signingKey: secretField(
      "Preview signing key",
      "Store it as a Paperclip secret. The worker signs preview tokens with it; the gateway holds the same value in its EnvironmentFile.",
    ),
    projects: projectsConfigField,
  },
};
