import { describe, expect, it } from "vitest";
import { plainEnvOnly, secretFreeResolutionInputs } from "./voice-preparation.js";

/**
 * PAR-15303 (D5): the four places a run's secret bindings enter the secret resolver. Each site holds one secret
 * binding and one plain value; a voice turn must keep the plain value and drop the binding at every site.
 */
const secret = { type: "secret_ref", secretId: "s-1" };
const userSecret = { type: "user_secret_ref", secretId: "s-2" };
const plain = { type: "plain", value: "ok" };
const inputs = () => ({
  environmentEnv: { ENV_SECRET: secret, ENV_PLAIN: plain },
  projectEnv: { PROJECT_SECRET: userSecret, PROJECT_PLAIN: plain },
  routineEnv: { ROUTINE_SECRET: secret, ROUTINE_PLAIN: plain },
  executionRunConfig: { model: "m", apiKey: secret, env: { RUN_SECRET: secret, RUN_PLAIN: plain } } as Record<string, unknown>,
});

describe("secretFreeResolutionInputs", () => {
  it("leaves every site untouched for a typed turn (no light preparation)", () => {
    const given = inputs();
    expect(secretFreeResolutionInputs(null, given)).toEqual(inputs());
    expect(secretFreeResolutionInputs({ secrets: "all" } as never, given)).toEqual(inputs());
  });

  it.each([
    ["environmentEnv", (out: ReturnType<typeof inputs>) => out.environmentEnv, { ENV_PLAIN: plain }],
    ["projectEnv", (out: ReturnType<typeof inputs>) => out.projectEnv, { PROJECT_PLAIN: plain }],
    ["routineEnv", (out: ReturnType<typeof inputs>) => out.routineEnv, { ROUTINE_PLAIN: plain }],
    ["executionRunConfig.env", (out: ReturnType<typeof inputs>) => out.executionRunConfig.env, { RUN_PLAIN: plain }],
  ])("drops the secret bindings at %s and keeps the plain values", (_site, pick, expected) => {
    const out = secretFreeResolutionInputs({ secrets: "none" } as never, inputs());
    expect(pick(out as ReturnType<typeof inputs>)).toEqual(expected);
    expect(JSON.stringify(out)).not.toContain("secretId");
  });

  it("drops a top-level secret binding of the run config and keeps other fields", () => {
    const out = secretFreeResolutionInputs({ secrets: "none" } as never, inputs());
    expect(out.executionRunConfig).not.toHaveProperty("apiKey");
    expect(out.executionRunConfig.model).toBe("m");
  });

  it("returns null for a site that held only secrets", () => {
    const out = secretFreeResolutionInputs({ secrets: "none" } as never,
      { ...inputs(), environmentEnv: { A: secret }, projectEnv: null, routineEnv: [] as unknown as Record<string, unknown> });
    expect(out.environmentEnv).toBeNull();
    expect(out.projectEnv).toBeNull();
    expect(out.routineEnv).toBeNull();
  });
});

describe("plainEnvOnly", () => {
  it("keeps string values only", () => {
    expect(plainEnvOnly({ A: "1", B: { type: "plain", value: "x" }, C: 3 })).toEqual({ A: "1" });
    expect(plainEnvOnly(undefined)).toEqual({});
  });
});
