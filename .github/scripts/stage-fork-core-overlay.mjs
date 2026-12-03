#!/usr/bin/env node
// Lay out the fork-core overlay staging dir (PAR-6866).
//   build-info.json
//   @paperclipai/<pkg>/{package.json,dist/,...}   one per workspace package that has dist/
//   ui-dist/                                       ui build output (npm ships it at @paperclipai/server/ui-dist)
// Env: STAGING (output dir), FULL_SHA. Run from the repo root after `pnpm build`.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// pnpm applies these publishConfig keys over the top level at pack time; they are not overrides.
const PUBLISH_ONLY = new Set(["access", "registry", "tag", "provenance", "directory", "linkDirectory", "executableFiles"]);

// Packages whose npm release ships the repo-root `skills/` bundle (mirrors scripts/release.sh).
// In git those skills live only at `<repo>/skills/`, not inside each package directory.
export const REPO_ROOT_SKILLS_PACKAGES = new Set([
  "@paperclipai/server",
  "@paperclipai/adapter-claude-local",
  "@paperclipai/adapter-codex-local",
]);

function toPublishedManifest(pkg, versions) {
  const out = { ...pkg };
  for (const [key, value] of Object.entries(pkg.publishConfig ?? {})) {
    if (!PUBLISH_ONLY.has(key)) out[key] = value;
  }
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    if (!out[field]) continue;
    out[field] = Object.fromEntries(
      Object.entries(out[field]).map(([dep, spec]) => {
        if (typeof spec !== "string" || !spec.startsWith("workspace:")) return [dep, spec];
        const range = spec.slice("workspace:".length);
        const v = versions.get(dep) ?? "*";
        return [dep, range === "^" ? `^${v}` : range === "~" ? `~${v}` : range === "*" || range === "" ? v : range];
      }),
    );
  }
  return out;
}

function listBundledSkillSlugs(repoSkillsDir) {
  if (!existsSync(repoSkillsDir)) return [];
  return readdirSync(repoSkillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(repoSkillsDir, entry.name, "SKILL.md")))
    .map((entry) => entry.name)
    .sort();
}

export function stageForkCoreOverlay({
  repoRoot = process.cwd(),
  staging,
  fullSha,
  workspace,
}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedStaging = path.resolve(staging ?? "");
  if (!staging || !/^[0-9a-f]{40}$/.test(fullSha ?? "")) {
    throw new Error("STAGING and a 40-char FULL_SHA are required");
  }

  rmSync(resolvedStaging, { recursive: true, force: true });
  mkdirSync(resolvedStaging, { recursive: true });

  const resolvedWorkspace = workspace ?? JSON.parse(
    execFileSync("pnpm", ["-r", "ls", "--json", "--depth", "-1"], {
      cwd: resolvedRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  const versions = new Map(resolvedWorkspace.map((p) => [p.name, p.version]));
  const repoSkillsDir = path.join(resolvedRoot, "skills");
  const bundledSkillSlugs = listBundledSkillSlugs(repoSkillsDir);
  if (bundledSkillSlugs.length === 0) {
    throw new Error(`repo-root bundled skills missing: ${repoSkillsDir}`);
  }

  const staged = [];
  for (const pkg of resolvedWorkspace) {
    if (!pkg.name?.startsWith("@paperclipai/") || path.resolve(pkg.path) === resolvedRoot) continue;
    if (pkg.name === "@paperclipai/ui") continue; // shipped as the top-level ui-dist/ below
    const dist = path.join(pkg.path, "dist");
    if (!existsSync(dist)) continue;
    const manifest = JSON.parse(readFileSync(path.join(pkg.path, "package.json"), "utf8"));
    const dest = path.join(resolvedStaging, pkg.name);
    mkdirSync(dest, { recursive: true });
    writeFileSync(path.join(dest, "package.json"), `${JSON.stringify(toPublishedManifest(manifest, versions), null, 2)}\n`);
    // dist plus any other plain `files` entries the npm package ships (skills, catalog, generated, ...).
    const entries = new Set(["dist"]);
    for (const f of manifest.files ?? []) {
      const clean = String(f).replace(/\/+$/, "");
      if (clean && !/[*!]/.test(clean) && clean !== "ui-dist") entries.add(clean);
    }
    for (const entry of entries) {
      const src = entry === "skills" && REPO_ROOT_SKILLS_PACKAGES.has(pkg.name)
        ? repoSkillsDir
        : path.join(pkg.path, entry);
      if (existsSync(src)) {
        cpSync(src, path.join(dest, entry), {
          recursive: true,
          dereference: true,
          filter: (candidate) => path.basename(candidate) !== ".DS_Store",
        });
      }
    }
    staged.push(pkg.name);
  }

  const uiSrc = path.join(resolvedRoot, "ui/dist");
  if (!existsSync(path.join(uiSrc, "index.html"))) throw new Error(`ui build output missing: ${uiSrc}/index.html`);
  cpSync(uiSrc, path.join(resolvedStaging, "ui-dist"), { recursive: true, dereference: true });

  writeFileSync(path.join(resolvedStaging, "build-info.json"), `${JSON.stringify({ commit: fullSha })}\n`);

  const required = ["server", "db", "shared", "adapter-utils", "plugin-sdk", "skills-catalog"].map((n) => `@paperclipai/${n}`);
  const missing = required.filter((n) => !staged.includes(n));
  if (missing.length) throw new Error(`required packages missing from overlay: ${missing.join(", ")}`);
  if (!staged.includes("@paperclipai/hermes-paperclip-adapter")) console.warn("::warning::@paperclipai/hermes-paperclip-adapter not staged");
  if (!staged.some((n) => n.startsWith("@paperclipai/adapter-"))) throw new Error("no @paperclipai/adapter-* packages staged");
  const runner = path.join(resolvedStaging, "@paperclipai/server/dist/vendor/paperclip-runner/bin/paperclip-runnerd");
  if (!existsSync(runner)) throw new Error(`runner binary missing from overlay: ${runner}`);
  for (const pkgName of REPO_ROOT_SKILLS_PACKAGES) {
    if (!staged.includes(pkgName)) continue;
    for (const slug of bundledSkillSlugs) {
      const stagedSkill = path.join(resolvedStaging, pkgName, "skills", slug, "SKILL.md");
      if (!existsSync(stagedSkill)) {
        throw new Error(`bundled skill missing from overlay (${pkgName}): ${stagedSkill}`);
      }
    }
  }

  return { staged, bundledSkillSlugs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { staged, bundledSkillSlugs } = stageForkCoreOverlay({
    repoRoot: process.cwd(),
    staging: process.env.STAGING ?? "",
    fullSha: process.env.FULL_SHA ?? "",
  });
  console.log(`staged ${staged.length} packages (${bundledSkillSlugs.length} bundled skills):\n${staged.sort().map((n) => `  ${n}`).join("\n")}`);
}
