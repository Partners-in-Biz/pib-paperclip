import type { GeminiSpendCaps } from "@partnersinbiz/pib-plugin-kit";

/**
 * Gemini Decisions spend cap for this plugin (PAR-17829 T2b), kit namespace `gemini-decisions-spend`, instance-wide:
 * USD 0.75 a UTC month and USD 0.1 a UTC day. One company may use all of the day cap (`companyShare: 1`).
 * Every Decisions call this plugin makes reserves its worst case against it before the request.
 */
export const DECISIONS_GEMINI_CAPS: GeminiSpendCaps = { monthCapMicroUsd: 750_000, dayCapMicroUsd: 100_000, companyShare: 1 };
