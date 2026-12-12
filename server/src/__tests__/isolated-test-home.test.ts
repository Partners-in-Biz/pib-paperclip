import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { createIsolatedTestHome, removeTempTreeWritable } from "./helpers/isolated-test-home.js";

afterEach(() => vi.restoreAllMocks());

it("removes immutable cache directories at process exit even after filesystem spies change", () => {
  const helper = fileURLToPath(new URL("./helpers/isolated-test-home.ts", import.meta.url));
  const result = execFileSync(process.execPath, ["--import", createRequire(import.meta.url).resolve("tsx"), "--input-type=module", "-e", `
    import fs from 'node:fs';
    import path from 'node:path';
    const { createIsolatedTestHome } = await import(process.argv[1]);
    const owned = createIsolatedTestHome();
    const cache = path.join(owned.home, 'runtime-skills', 'immutable');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, 'SKILL.md'), 'read-only fixture');
    fs.chmodSync(path.join(cache, 'SKILL.md'), 0o444);
    fs.chmodSync(cache, 0o555);
    process.once('exit', owned.cleanup);
    fs.rmSync = () => { throw Object.assign(new Error('simulated read-only filesystem'), { code: 'EACCES' }); };
    console.log(owned.home);
  `, helper], { encoding: "utf8" });
  const home = result.trim();
  expect(path.basename(home)).toMatch(/^paperclip-vitest-home-/);
  expect(fs.existsSync(home)).toBe(false);
});

it("never follows links from an owned home into another directory", () => {
  const owned = createIsolatedTestHome();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cleanup-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "private"), "retained");
    fs.chmodSync(outside, 0o555);
    fs.symlinkSync(outside, path.join(owned.home, "external"));
    owned.cleanup();
    expect(fs.existsSync(owned.home)).toBe(false);
    expect(fs.readFileSync(path.join(outside, "private"), "utf8")).toBe("retained");
    expect(fs.statSync(outside).mode & 0o777).toBe(0o555);
  } finally {
    fs.chmodSync(outside, 0o700);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

it("refuses a replaced home instead of deleting its replacement", () => {
  const owned = createIsolatedTestHome();
  const retained = `${owned.home}-retained`;
  fs.renameSync(owned.home, retained);
  fs.symlinkSync(retained, owned.home);
  try {
    expect(owned.cleanup).toThrow("Refusing to clean a replaced isolated test home");
    expect(fs.statSync(retained).isDirectory()).toBe(true);
  } finally {
    fs.unlinkSync(owned.home);
    fs.rmSync(retained, { recursive: true, force: true });
  }
});

it("removeTempTreeWritable removes a tree with 0444 files in 0555 directories", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cleanup-readonly-"));
  const nested = path.join(root, "a", "b");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "f"), "x", { mode: 0o444 });
  fs.chmodSync(nested, 0o555);
  fs.chmodSync(path.join(root, "a"), 0o555);
  try {
    removeTempTreeWritable(root);
    expect(fs.existsSync(root)).toBe(false);
  } finally {
    if (fs.existsSync(root)) {
      fs.chmodSync(path.join(root, "a"), 0o700);
      fs.chmodSync(nested, 0o700);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

it("a real vitest run (forks pool) leaves no paperclip-vitest-* folders", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cleanup-scratch-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cleanup-project-"));
  const helpers = fileURLToPath(new URL("./helpers/", import.meta.url));
  const setup = fileURLToPath(new URL("./setup-supertest.ts", import.meta.url));
  const vitestBin = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
  try {
    fs.writeFileSync(path.join(project, "vitest.config.mjs"), `export default { test: {
      pool: "forks", include: ["*.probe.mjs"],
      globalSetup: [${JSON.stringify(path.join(helpers, "test-run-root.global-setup.ts"))}],
      setupFiles: [${JSON.stringify(setup)}],
    } };\n`);
    fs.writeFileSync(path.join(project, "a.probe.mjs"), `import fs from "node:fs";
      import path from "node:path";
      import { expect, it } from "vitest";
      it("makes read-only state", () => {
        const ro = path.join(process.env.CODEX_HOME, "ro");
        fs.mkdirSync(ro);
        fs.writeFileSync(path.join(ro, "f"), "x", { mode: 0o444 });
        fs.chmodSync(ro, 0o555);
        expect(process.env.PAPERCLIP_HOME).toContain("paperclip-vitest-");
      });\n`);
    const env = { ...process.env, TMPDIR: scratch };
    delete env.CODEX_HOME;
    execFileSync(process.execPath, [vitestBin, "run", "--root", project, "--config", path.join(project, "vitest.config.mjs")], { encoding: "utf8", env, stdio: "pipe" });
    expect(fs.readdirSync(scratch).filter((n) => n.startsWith("paperclip-vitest-"))).toEqual([]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
}, 60_000);
