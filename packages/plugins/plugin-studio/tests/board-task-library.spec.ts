import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { studioAssetMentionMarkdown } from "../src/ui/BoardTaskLibrary.js";

describe("Studio task side-panel library", () => {
  it("formats Studio asset references with entity:// mention syntax and Studio deep link", () => {
    const md = studioAssetMentionMarkdown({ id: "asset-42", name: "Promo [Final]" });
    expect(md).toBe(
      "[@asset:Promo Final](entity://partnersinbiz.studio/card-asset/asset-42?href=%2Fstudio%3Fasset%3Dasset-42) ",
    );
  });

  it("reports task.studio.tab-visible as visible for a company", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);
    const res = await harness.getData("task.studio.tab-visible", {
      companyId: "a1600000-0000-4000-8000-000000000001",
      issueId: "b1600000-0000-4000-8000-000000000001",
    });
    expect(res).toEqual({ visible: true });
  });
});
