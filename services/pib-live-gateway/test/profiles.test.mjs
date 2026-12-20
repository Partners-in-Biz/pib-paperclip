// T8: shipped profile templates, the static fixture served through the gateway, and the
// egress refusal. The live deny check (BPF in the unit) is measured on the host in T9a/T10.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Registry } from "../src/registry.mjs";
import { startGateway } from "../src/gateway.mjs";
import { parseProfile, ProfileError } from "../src/lifecycle/profile.mjs";
import { GB, KEY, adminCall, http, tempDir } from "./helpers.mjs";

const PKG = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const template = (name) => JSON.parse(readFileSync(`${PKG}/profiles/${name}.json`, "utf8"));

test("both templates parse once cwd is set, and storybook matches the plan", () => {
  const fixture = parseProfile({ ...template("static-fixture"), cwd: PKG }, { expectedName: "static-fixture" });
  assert.deepEqual([...fixture.command], ["node", "fixtures/static-site/server.mjs"]);
  const sb = parseProfile({ ...template("storybook"), cwd: PKG }, { expectedName: "storybook" });
  assert.deepEqual([...sb.command], ["storybook", "dev", "-p", "$PORT", "-c", "storybook/.storybook", "--ci", "--no-open"]);
  assert.deepEqual({ ...sb.env }, { PIB_LIVE_HMR_CLIENT_PORT: "443", STORYBOOK_DISABLE_TELEMETRY: "1" });
});

test("a template with its placeholder cwd is refused, and so is any declared egress", () => {
  for (const name of ["static-fixture", "storybook"]) {
    assert.throws(() => parseProfile(template(name)), (e) => e instanceof ProfileError && e.code === "cwd_missing");
    assert.ok(!("egress" in template(name)), `${name} template declares no egress`);
    for (const egress of [["registry.npmjs.org"], ["*"], true, "yes", { host: "x" }]) {
      assert.throws(
        () => parseProfile({ ...template(name), cwd: PKG, egress }),
        (e) => e instanceof ProfileError && e.code === "egress_not_supported" && /no outbound network/.test(e.message),
      );
    }
  }
});

test("the static fixture serves through the gateway (token, cookie, Host rewrite)", async () => {
  const stateDir = tempDir();
  Registry.init(stateDir);
  const gw = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_HOST_SUFFIX: "live.test", LIVE_CGROUP_ROOT: "off" },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: () => {},
  });
  let id;
  try {
    const p = (await adminCall(gw, "POST", "/previews", { issueId: "t8", companyId: "co", profile: "static-fixture" })).json;
    id = p.id;
    const started = await adminCall(gw, "POST", `/previews/${id}/start`, { profile: { ...template("static-fixture"), cwd: PKG } });
    assert.equal(started.status, 200, started.body);
    const { token } = (await adminCall(gw, "POST", `/previews/${id}/token`, { userId: "u" })).json;
    const pub = (path, headers = {}) => http({ port: gw.publicPort, path, headers: { host: p.host, ...headers } });

    assert.equal((await pub("/")).status, 401, "no cookie, no page");
    const ex = await pub(`/?__live_token=${encodeURIComponent(token)}`);
    assert.equal(ex.status, 302);
    const cookie = ex.headers["set-cookie"][0].split(";")[0];

    // The fixture refuses any Host but its own loopback address: 200 proves the T1 rewrite.
    // The child needs a moment to bind its port.
    let page;
    for (let i = 0; i < 40; i++) {
      page = await pub("/", { cookie });
      if (page.status === 200) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(page.status, 200);
    assert.match(page.body, /Live preview fixture/);
    assert.equal((await pub("/app.js", { cookie })).status, 200);
    assert.equal((await pub("/missing", { cookie })).status, 404);
  } finally {
    if (id) await adminCall(gw, "POST", `/previews/${id}/stop`);
    await gw.close();
  }
});

test("admin start refuses a profile that declares egress, nothing spawned", async () => {
  const stateDir = tempDir();
  Registry.init(stateDir);
  const gw = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_CGROUP_ROOT: "off" },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: () => {},
  });
  try {
    const p = (await adminCall(gw, "POST", "/previews", { issueId: "t8e", companyId: "co", profile: "storybook" })).json;
    const r = await adminCall(gw, "POST", `/previews/${p.id}/start`, { profile: { ...template("storybook"), cwd: PKG, egress: ["registry.npmjs.org"] } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "egress_not_supported");
    assert.equal((await adminCall(gw, "GET", "/previews")).json.previews.find((x) => x.id === p.id).status, "registered");
  } finally {
    await gw.close();
  }
});
