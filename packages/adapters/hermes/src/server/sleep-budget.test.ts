import { describe, expect, it } from "vitest";

import { getConfigSchema } from "./config-schema.js";
import { applySleepBudgetEnv, SLEEP_BUDGET_CALL_ENV, SLEEP_BUDGET_RUN_ENV } from "./sleep-budget.js";

describe("applySleepBudgetEnv", () => {
  it("passes configured limits, including 0 (off)", () => {
    const env: Record<string, string> = {};
    applySleepBudgetEnv(env, { sleepBudgetCallSec: 90, sleepBudgetRunSec: "0" });
    expect(env[SLEEP_BUDGET_CALL_ENV]).toBe("90");
    expect(env[SLEEP_BUDGET_RUN_ENV]).toBe("0");
  });

  it("drops inherited values and leaves Hermes defaults when unset or invalid", () => {
    const env: Record<string, string> = { [SLEEP_BUDGET_CALL_ENV]: "9999", [SLEEP_BUDGET_RUN_ENV]: "9999" };
    applySleepBudgetEnv(env, { sleepBudgetCallSec: -5, sleepBudgetRunSec: "abc" });
    expect(env).toEqual({});
  });

  it("is in the adapter config schema", () => {
    const keys = getConfigSchema().fields.map((f) => f.key);
    expect(keys).toContain("sleepBudgetCallSec");
    expect(keys).toContain("sleepBudgetRunSec");
  });
});
