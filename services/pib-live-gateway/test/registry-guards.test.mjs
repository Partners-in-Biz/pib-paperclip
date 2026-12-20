import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Registry, REGISTRY_FILE } from "../src/registry.mjs";
import { checkStart, parseMemAvailable, WEEK_MS } from "../src/guards.mjs";
import { GB, tempDir } from "./helpers.mjs";

const plenty = () => 8 * GB;

function freshRegistry() {
  const dir = tempDir();
  Registry.init(dir);
  return Registry.load(dir);
}

test("one stable random 128-bit id per issue, file written 0600", () => {
  const reg = freshRegistry();
  const a = reg.upsert({ issueId: "issue-1", companyId: "c", profile: "static" });
  assert.match(a.preview.id, /^[0-9a-f]{32}$/);
  assert.equal(a.newHost, true);
  reg.update(a.preview.id, { status: "stopped" });
  const b = reg.upsert({ issueId: "issue-1", companyId: "c", profile: "static" });
  assert.equal(b.preview.id, a.preview.id);
  assert.equal(b.newHost, false);
  assert.notEqual(reg.upsert({ issueId: "issue-2", companyId: "c", profile: "static" }).preview.id, a.preview.id);
  assert.equal(statSync(reg.path).mode & 0o777, 0o600);
  const reloaded = Registry.load(reg.stateDir);
  assert.equal(reloaded.status, "ok");
  assert.equal(reloaded.byIssue("issue-1").id, a.preview.id);
});

test("fail closed: missing or corrupt registry at boot refuses new previews", () => {
  const missing = Registry.load(tempDir());
  assert.equal(missing.status, "missing");
  const r1 = checkStart({ registry: missing, issueId: "i", readMem: plenty });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, "registry_unavailable");
  assert.throws(() => missing.upsert({ issueId: "i", companyId: "c", profile: "p" }), /registry is missing/);

  const dir = tempDir();
  writeFileSync(join(dir, REGISTRY_FILE), "{not json");
  const corrupt = Registry.load(dir);
  assert.equal(corrupt.status, "corrupt");
  assert.equal(checkStart({ registry: corrupt, issueId: "i", readMem: plenty }).code, "registry_unavailable");
  writeFileSync(join(dir, REGISTRY_FILE), JSON.stringify({ version: 1, previews: { "../x": {} }, hostLog: [] }));
  assert.equal(Registry.load(dir).status, "corrupt");
});

test("init never overwrites an existing registry", () => {
  const reg = freshRegistry();
  reg.upsert({ issueId: "keep", companyId: "c", profile: "p" });
  const before = readFileSync(reg.path, "utf8");
  assert.equal(Registry.init(reg.stateDir), false);
  assert.equal(readFileSync(reg.path, "utf8"), before);
});

test("memory guard: below 3 GB or unreadable is refused", () => {
  const reg = freshRegistry();
  assert.equal(checkStart({ registry: reg, issueId: "i", readMem: () => 3 * GB - 1 }).code, "low_memory");
  assert.equal(checkStart({ registry: reg, issueId: "i", readMem: () => { throw new Error("EACCES"); } }).code, "low_memory");
  assert.equal(checkStart({ registry: reg, issueId: "i", readMem: () => 3 * GB }).ok, true);
  assert.equal(parseMemAvailable("MemTotal: 1 kB\nMemAvailable:    4194304 kB\n"), 4 * GB);
  assert.equal(parseMemAvailable("MemTotal: 1 kB\n"), null);
});

test("cap 3: the 4th preview is refused with a message; an already active issue passes", () => {
  const reg = freshRegistry();
  for (const i of [1, 2, 3]) {
    assert.equal(checkStart({ registry: reg, issueId: `i${i}`, readMem: plenty }).ok, true);
    reg.upsert({ issueId: `i${i}`, companyId: "c", profile: "p" });
  }
  const fourth = checkStart({ registry: reg, issueId: "i4", readMem: plenty });
  assert.equal(fourth.ok, false);
  assert.equal(fourth.code, "cap_reached");
  assert.equal(fourth.status, 409);
  assert.match(fourth.message, /3 live previews are already running/);
  assert.equal(checkStart({ registry: reg, issueId: "i2", readMem: plenty }).existing, true);
  reg.update(reg.byIssue("i1").id, { status: "stopped" });
  assert.equal(checkStart({ registry: reg, issueId: "i4", readMem: plenty }).ok, true);
});

test("10 new hosts per week; reusing an issue's host does not count", () => {
  const reg = freshRegistry();
  const t0 = 10 * WEEK_MS;
  for (let i = 0; i < 10; i++) {
    reg.upsert({ issueId: `h${i}`, companyId: "c", profile: "p", now: t0 + i });
    reg.update(reg.byIssue(`h${i}`).id, { status: "stopped" });
  }
  const eleventh = checkStart({ registry: reg, issueId: "h10", readMem: plenty, now: t0 + 100 });
  assert.equal(eleventh.code, "host_cap");
  assert.equal(eleventh.status, 429);
  assert.equal(checkStart({ registry: reg, issueId: "h3", readMem: plenty, now: t0 + 100 }).ok, true);
  assert.equal(checkStart({ registry: reg, issueId: "h10", readMem: plenty, now: t0 + WEEK_MS + 10 }).ok, true);
});
