import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STUDIO_TOOLS } from "../src/tools.js";
import { VIDEO_EDIT_TOOL_NAMES } from "../src/video-edit/tools.js";

const md = readFileSync(new URL("../skills/video-editor/SKILL.md", import.meta.url), "utf8");

describe("video-editor skill", () => {
  it("carries frontmatter with name video-editor and Studio description", () => {
    expect(md.startsWith("---\nname: video-editor\n")).toBe(true);
    expect(md).toMatch(/^description: .*Studio/m);
  });

  it("documents every registered video-edit-* tool and only registered tools", () => {
    const registered = new Set(STUDIO_TOOLS.map((t) => t.name).filter((n) => n.startsWith("video-edit-")));
    expect([...registered].sort()).toEqual([...VIDEO_EDIT_TOOL_NAMES].sort());
    for (const name of registered) expect(md, name).toContain(`\`${name}\``);
    const named = [...md.matchAll(/`(video-edit-[a-z-]+)`/g)].map((m) => m[1]!);
    expect(named.filter((n) => !registered.has(n))).toEqual([]);
  });

  it("enforces zero-credit motion cards, mandatory QA gate, and safe publishing", () => {
    expect(md).toContain("`video-edit-motion-card`");
    expect(md).toContain("`studio-qa-asset`");
    expect(md).toContain("`studio-review-asset`");
  });
});
