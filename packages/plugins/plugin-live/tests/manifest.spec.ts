import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { GATEWAY_ADMIN_ORIGIN } from "../src/namespace.js";
import { gatewayFetch, gatewayUrl } from "../src/loopback.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

describe("manifest", () => {
  it("matches package.json and lists exactly the planned capabilities", () => {
    expect(manifest.version).toBe(pkg.version);
    expect([...(manifest.capabilities ?? [])].sort()).toEqual(
      [
        "access.members.read",
        "plugin.state.read",
        "plugin.state.write",
        "events.subscribe",
        "events.emit",
        "issue.comments.create",
        "issue.attachments.write",
        "issues.read",
        "secrets.read-ref",
        "execution.workspaces.read",
        "agent.tools.register",
        "ui.detailTab.register",
        "ui.page.register",
      ].sort(),
    );
  });

  it("has the task card and the page slots, and the three tools", () => {
    expect(manifest.ui?.slots?.map((s) => [s.type, s.exportName])).toEqual([
      ["taskDetailView", "LiveTaskCard"],
      ["page", "LiveStagePage"],
    ]);
    expect(manifest.tools?.map((t) => t.name)).toEqual(["live_note", "live_pending_pins", "live_ack_pin"]);
  });

  it("keeps the signing key a secret ref and has the projects setting", () => {
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { format?: string; type?: string }> }).properties;
    expect(props.signingKey!.format).toBe("secret-ref");
    expect(props.projects!.type).toBe("array");
  });

  it("loads in the harness and registers its action and tools", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);
    expect(await harness.performAction("live.token", {}, { companyId: "c1", actor: { type: "user", userId: "u1" } })).toMatchObject({ ok: false });
  });
});

describe("loopback gateway fetch (T0 decision)", () => {
  it("targets 127.0.0.1:41901 and nothing else", () => {
    expect(GATEWAY_ADMIN_ORIGIN).toBe("http://127.0.0.1:41901");
    expect(gatewayUrl("/health").href).toBe("http://127.0.0.1:41901/health");
    for (const bad of ["//evil.example/x", "http://evil.example/", "health", "/\\evil"]) {
      expect(() => gatewayUrl(bad), bad).toThrow();
    }
  });

  it("uses plain fetch, refuses redirects, and times out", async () => {
    const seen: Array<{ url: URL; init: RequestInit }> = [];
    const f = gatewayFetch((async (url: URL, init: RequestInit) => { seen.push({ url, init }); return new Response("ok"); }) as unknown as typeof fetch);
    await f("/previews");
    expect(seen[0]!.url.href).toBe("http://127.0.0.1:41901/previews");
    expect(seen[0]!.init.redirect).toBe("error");
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });
});
