import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { stageForkCoreOverlay } from "../../.github/scripts/stage-fork-core-overlay.mjs";

const FULL_SHA = "a".repeat(40);

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, value);
}

function makeFixtureRepo(root) {
  writeText(path.join(root, "skills/paperclip/SKILL.md"), "---\nname: paperclip\n---\n");
  writeText(path.join(root, "skills/paperclip-canvas/SKILL.md"), "---\nname: paperclip-canvas\n---\n");
  writeText(path.join(root, "skills/paperclip-canvas/references/format.md"), "# format\n");
  writeText(path.join(root, "ui/dist/index.html"), "<!doctype html>\n");

  const specs = [
    {
      name: "@paperclipai/server",
      rel: "server",
      files: ["dist", "ui-dist", "skills", "scripts/install-copilot-assets.mjs"],
      extraFiles: [
        "dist/index.js",
        "dist/vendor/paperclip-runner/bin/paperclip-runnerd",
        "scripts/install-copilot-assets.mjs",
      ],
    },
    { name: "@paperclipai/db", rel: "packages/db", files: ["dist"], extraFiles: ["dist/index.js"] },
    { name: "@paperclipai/shared", rel: "packages/shared", files: ["dist"], extraFiles: ["dist/index.js"] },
    { name: "@paperclipai/adapter-utils", rel: "packages/adapter-utils", files: ["dist"], extraFiles: ["dist/index.js"] },
    { name: "@paperclipai/plugin-sdk", rel: "packages/plugins/sdk", files: ["dist"], extraFiles: ["dist/index.js"] },
    {
      name: "@paperclipai/skills-catalog",
      rel: "packages/skills-catalog",
      files: ["dist", "catalog"],
      extraFiles: ["dist/index.js", "catalog/index.json"],
    },
    {
      name: "@paperclipai/adapter-claude-local",
      rel: "packages/adapters/claude-local",
      files: ["dist", "skills"],
      extraFiles: ["dist/index.js"],
    },
    {
      name: "@paperclipai/adapter-codex-local",
      rel: "packages/adapters/codex-local",
      files: ["dist", "skills"],
      extraFiles: ["dist/index.js"],
    },
    {
      name: "@paperclipai/hermes-paperclip-adapter",
      rel: "packages/adapters/hermes",
      files: ["dist", "skills", "ui-parser.cjs"],
      extraFiles: ["dist/index.js", "skills/hermes-only/SKILL.md", "ui-parser.cjs"],
    },
  ];

  const workspace = [{ name: "paperclip-monorepo", version: "0.0.0", path: root }];
  for (const spec of specs) {
    const pkgPath = path.join(root, spec.rel);
    writeJson(path.join(pkgPath, "package.json"), {
      name: spec.name,
      version: "0.3.1",
      files: spec.files,
    });
    for (const relFile of spec.extraFiles) {
      writeText(path.join(pkgPath, relFile), `// ${spec.name}/${relFile}\n`);
    }
    workspace.push({ name: spec.name, version: "0.3.1", path: pkgPath });
  }
  return workspace;
}

test("stageForkCoreOverlay stages repo-root skills into server and local adapters while preserving package-own skills", () => {
  const root = mkdtempSync(path.join(tmpdir(), "stage-fork-core-overlay-"));
  const staging = path.join(root, "staging");
  try {
    const workspace = makeFixtureRepo(root);
    const result = stageForkCoreOverlay({ repoRoot: root, staging, fullSha: FULL_SHA, workspace });

    assert.deepEqual(result.bundledSkillSlugs, ["paperclip", "paperclip-canvas"]);

    for (const pkgName of [
      "@paperclipai/server",
      "@paperclipai/adapter-claude-local",
      "@paperclipai/adapter-codex-local",
    ]) {
      assert.equal(
        existsSync(path.join(staging, pkgName, "skills/paperclip-canvas/SKILL.md")),
        true,
        `${pkgName} must include paperclip-canvas`,
      );
      assert.equal(
        existsSync(path.join(staging, pkgName, "skills/paperclip-canvas/references/format.md")),
        true,
        `${pkgName} must include nested skill references`,
      );
    }

    // Hermes keeps its own package-local skills/ instead of being overwritten by repo-root skills/.
    assert.equal(
      existsSync(path.join(staging, "@paperclipai/hermes-paperclip-adapter/skills/hermes-only/SKILL.md")),
      true,
    );
    assert.equal(
      existsSync(path.join(staging, "@paperclipai/hermes-paperclip-adapter/skills/paperclip-canvas/SKILL.md")),
      false,
    );

    // Other declared files entries are still staged alongside dist/.
    assert.equal(
      existsSync(path.join(staging, "@paperclipai/skills-catalog/catalog/index.json")),
      true,
    );
    assert.equal(
      existsSync(path.join(staging, "@paperclipai/server/scripts/install-copilot-assets.mjs")),
      true,
    );
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(staging, "build-info.json"), "utf8")),
      { commit: FULL_SHA },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageForkCoreOverlay fails when repo-root bundled skills are missing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "stage-fork-core-overlay-missing-"));
  const staging = path.join(root, "staging");
  try {
    const workspace = makeFixtureRepo(root);
    rmSync(path.join(root, "skills"), { recursive: true, force: true });
    assert.throws(
      () => stageForkCoreOverlay({ repoRoot: root, staging, fullSha: FULL_SHA, workspace }),
      /repo-root bundled skills missing/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
