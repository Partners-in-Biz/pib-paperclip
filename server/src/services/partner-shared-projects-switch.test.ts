import { describe, expect, it } from "vitest";
import { partnerSharedProjectsEnabled } from "./partner-shared-projects-switch.js";

describe("PAPERCLIP_PARTNER_SHARED_PROJECTS switch", () => {
  it("is on only for exactly `on`", () => {
    expect(partnerSharedProjectsEnabled({ PAPERCLIP_PARTNER_SHARED_PROJECTS: "on" })).toBe(true);
  });

  it.each([
    ["unset", undefined],
    ["off", "off"],
    ["ON", "ON"],
    ["true", "true"],
    ["1", "1"],
    ["padded", " on "],
    ["garbage", "yes-please"],
    ["empty", ""],
  ])("is off when the value is %s", (_label, value) => {
    const env: NodeJS.ProcessEnv = value === undefined ? {} : { PAPERCLIP_PARTNER_SHARED_PROJECTS: value };
    expect(partnerSharedProjectsEnabled(env)).toBe(false);
  });

  it("is off when reading the environment throws", () => {
    const env = new Proxy({}, { get() { throw new Error("environment unavailable"); } }) as NodeJS.ProcessEnv;
    expect(partnerSharedProjectsEnabled(env)).toBe(false);
  });

  it("reads the process environment on every call, without caching", () => {
    const previous = process.env.PAPERCLIP_PARTNER_SHARED_PROJECTS;
    try {
      process.env.PAPERCLIP_PARTNER_SHARED_PROJECTS = "on";
      expect(partnerSharedProjectsEnabled()).toBe(true);
      delete process.env.PAPERCLIP_PARTNER_SHARED_PROJECTS;
      expect(partnerSharedProjectsEnabled()).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_PARTNER_SHARED_PROJECTS;
      else process.env.PAPERCLIP_PARTNER_SHARED_PROJECTS = previous;
    }
  });
});
