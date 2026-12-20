// T3: deploy artifacts. install.sh/rollback.sh run against a temp --root: dry-run changes
// nothing, --apply adds exactly the listed paths, rollback --apply restores the tree byte for
// byte. `caddy validate` and `systemd-analyze verify` run when the binaries exist.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.mjs";

const DEPLOY = fileURLToPath(new URL("../deploy/", import.meta.url)).replace(/\/$/, "");
const has = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
const HAS_CADDY = has("caddy");

const CADDYFILE = `# host config\n{\n\temail ops@example.com\n}\n\nexample.com {\n\trespond "hi"\n}\n`;

function fakeRoot() {
  const root = tempDir("deploy-root-");
  for (const d of ["opt", "etc/systemd/system", "etc/caddy", "var/lib/caddy/.local/share/caddy/certificates/acme"]) {
    mkdirSync(join(root, d), { recursive: true });
  }
  writeFileSync(join(root, "etc/caddy/Caddyfile"), CADDYFILE);
  return root;
}

function run(script, root, ...args) {
  const r = spawnSync("bash", [join(DEPLOY, script), "--root", root, "--no-dns-check", ...args], {
    encoding: "utf8",
    env: { ...process.env, LIVE_DEPLOY_NODE_BIN: process.execPath, XDG_DATA_HOME: join(root, ".xdg"), XDG_CONFIG_HOME: join(root, ".xdg") },
  });
  return { ...r, out: r.stdout + r.stderr };
}

// path -> mode + content hash, for every entry under root (ignoring caddy's own XDG dir).
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const rel = p.slice(root.length);
      if (rel.startsWith("/.xdg")) continue;
      const st = lstatSync(p);
      if (st.isDirectory()) {
        out[rel + "/"] = (st.mode & 0o7777).toString(8);
        walk(p);
      } else {
        out[rel] = (st.mode & 0o7777).toString(8) + " " + createHash("sha256").update(readFileSync(p)).digest("hex");
      }
    }
  };
  walk(root);
  return out;
}

const skipCaddy = HAS_CADDY ? false : "caddy not installed";

test("unit file carries the rev 6 properties", () => {
  const unit = readFileSync(join(DEPLOY, "pib-live-gateway.service"), "utf8");
  for (const line of [
    "KillMode=control-group", "IPAddressDeny=any", "IPAddressAllow=localhost", "MemoryMax=6G",
    "TasksMax=1024", "Delegate=yes", "User=paperclip", "EnvironmentFile=/etc/pib-live-gateway/gateway.env",
    "RestartPreventExitStatus=78",
  ]) {
    assert.match(unit, new RegExp(`^${line}$`, "m"), line);
  }
});

test("systemd-analyze verify passes on the unit", { skip: has("systemd-analyze") ? false : "no systemd-analyze" }, () => {
  const r = spawnSync("systemd-analyze", ["verify", join(DEPLOY, "pib-live-gateway.service")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  // ExecStart node is absent on CI hosts; anything else is a real finding.
  const findings = r.stderr.split("\n").filter((l) => l.trim() && !/node24\/bin\/node|Command .* is not executable/.test(l));
  assert.deepEqual(findings, []);
});

test("EnvironmentFile template names keys and holds no value", () => {
  const env = readFileSync(join(DEPLOY, "gateway.env.template"), "utf8");
  assert.match(env, /^LIVE_SIGNING_KEY=$/m);
  for (const line of env.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    assert.match(line, /^[A-Z_]+=$/, `active line carries a value: ${line}`);
  }
});

test("DNS spec says DNS-only and why", () => {
  const dns = readFileSync(join(DEPLOY, "DNS.md"), "utf8");
  assert.match(dns, /\*\.live\.partnersinbiz\.online/);
  assert.match(dns, /DNS only/i);
  assert.match(dns, /grey cloud/i);
  assert.match(dns, /edge certificate/i);
  assert.match(dns, /TLS handshake/i);
});

test("live.caddy + global snippet pass caddy validate on a temp copy", { skip: skipCaddy }, () => {
  const dir = tempDir("caddy-validate-");
  const file = join(dir, "Caddyfile");
  writeFileSync(file, `{\n${readFileSync(join(DEPLOY, "caddyfile-global.snippet"), "utf8")}}\nimport ${DEPLOY}/live.caddy\n`);
  const r = spawnSync("caddy", ["validate", "--adapter", "caddyfile", "--config", file], {
    encoding: "utf8", env: { ...process.env, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /Valid configuration/);
  const adapted = spawnSync("caddy", ["adapt", "--adapter", "caddyfile", "--config", file], { encoding: "utf8" });
  const tls = JSON.parse(adapted.stdout).apps.tls.automation;
  assert.equal(tls.on_demand.permission.endpoint, "http://127.0.0.1:41901/ask");
  assert.deepEqual(tls.policies[0], { subjects: ["*.live.partnersinbiz.online"], on_demand: true });
});

test("install --dry-run changes nothing and validates the rendered Caddyfile", { skip: skipCaddy }, () => {
  const root = fakeRoot();
  const before = snapshot(root);
  const r = run("install.sh", root, "--dry-run");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /mode: DRY-RUN/);
  assert.match(r.out, /caddy validate: Valid configuration/);
  assert.match(r.out, /\| \+\ton_demand_tls \{/);
  assert.match(r.out, /done \(dry-run, nothing changed\)/);
  assert.deepEqual(snapshot(root), before);
});

test("install --apply adds the listed paths; rollback --apply removes all of it", { skip: skipCaddy }, () => {
  const root = fakeRoot();
  // A certificate Caddy issued for a preview host, and one it did not.
  const certs = join(root, "var/lib/caddy/.local/share/caddy/certificates/acme");
  mkdirSync(join(certs, "example.com"));
  writeFileSync(join(certs, "example.com/example.com.crt"), "keep");
  const before = snapshot(root);
  mkdirSync(join(certs, "abc123.live.partnersinbiz.online"));
  writeFileSync(join(certs, "abc123.live.partnersinbiz.online/abc123.live.partnersinbiz.online.crt"), "x");

  const inst = run("install.sh", root, "--apply");
  assert.equal(inst.status, 0, inst.out);
  assert.match(inst.out, /unit enabled, not started/);

  const mode = (p) => (statSync(join(root, p)).mode & 0o7777).toString(8);
  assert.equal(mode("etc/pib-live-gateway"), "700");
  assert.equal(mode("etc/pib-live-gateway/gateway.env"), "600");
  assert.equal(mode("var/lib/pib-live-gateway"), "700");
  assert.equal(mode("etc/systemd/system/pib-live-gateway.service"), "644");
  assert.ok(statSync(join(root, "opt/pib-live-gateway/src/main.mjs")).isFile());
  assert.ok(statSync(join(root, "var/lib/pib-live-gateway/registry.json")).isFile());
  assert.equal(readFileSync(join(root, "etc/caddy/pib-live.caddy"), "utf8"), readFileSync(join(DEPLOY, "live.caddy"), "utf8"));
  const caddyfile = readFileSync(join(root, "etc/caddy/Caddyfile"), "utf8");
  assert.match(caddyfile, /^\{\n\t# BEGIN pib-live-gateway on_demand_tls.*\n\ton_demand_tls \{\n\t\task http:\/\/127\.0\.0\.1:41901\/ask\n\t\}\n/m);
  assert.ok(caddyfile.endsWith(`import ${root}/etc/caddy/pib-live.caddy\n# END pib-live-gateway import\n`));
  const ok = spawnSync("caddy", ["validate", "--adapter", "caddyfile", "--config", join(root, "etc/caddy/Caddyfile")], {
    encoding: "utf8", env: { ...process.env, XDG_DATA_HOME: join(root, ".xdg") },
  });
  assert.equal(ok.status, 0, ok.stderr);

  // A second install is idempotent: the Caddyfile is not edited twice.
  const again = run("install.sh", root, "--apply");
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, /already has the pib-live-gateway blocks/);
  assert.equal(readFileSync(join(root, "etc/caddy/Caddyfile"), "utf8"), caddyfile);

  const dry = run("rollback.sh", root, "--dry-run");
  assert.equal(dry.status, 0, dry.out);
  assert.ok(statSync(join(root, "opt/pib-live-gateway")).isDirectory(), "rollback dry-run left the install");

  const rb = run("rollback.sh", root, "--apply");
  assert.equal(rb.status, 0, rb.out);
  assert.deepEqual(snapshot(root), before);
});

test("install refuses a Caddyfile that already has its own on_demand_tls block", { skip: skipCaddy }, () => {
  const root = fakeRoot();
  writeFileSync(join(root, "etc/caddy/Caddyfile"), CADDYFILE.replace("{\n", "{\n\ton_demand_tls {\n\t\task http://x/\n\t}\n"));
  const before = snapshot(root);
  const r = run("install.sh", root, "--apply");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /already has an on_demand_tls block/);
  assert.deepEqual(snapshot(root), before);
});
