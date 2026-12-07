import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * PAR-16389 (plan PAR-16383 rev 2, section 7 S1, open point N12): every source
 * file that can start a program on the server is listed here and classified.
 * A new file that imports `child_process` or `execa` fails this test until
 * someone decides whether the host AI login policy must check it.
 *
 * - `policy`: reached only after a host AI login policy check (run start in
 *   `prepareHeartbeatExecutionConfiguration`, or its own call to
 *   `companyMayUseHostAiLogin` / `assertCompanyAllowsHostCommands`).
 * - `unreachable`: a company cannot reach it with the host AI sign-in or with a
 *   command of its own choosing (fixed program and arguments, server lifecycle,
 *   instance-admin only, deployment gated, or a type-only import).
 */
type Classification = { kind: "policy" | "unreachable"; reason: string };

const RUN = "agent run path, admitted by prepareHeartbeatExecutionConfiguration (host_ai_login_not_allowed)";
const GIT = "fixed git/tar plumbing with server-chosen arguments";

const HOST_PROGRAM_START_FILES: Readonly<Record<string, Classification>> = {
  "packages/adapter-utils/src/acpx-engine/execute.ts": { kind: "policy", reason: RUN },
  "packages/adapter-utils/src/acpx-engine/local-process-control.ts": { kind: "policy", reason: RUN },
  "packages/adapter-utils/src/acpx-engine/run-site-host.ts": { kind: "policy", reason: RUN },
  "packages/adapter-utils/src/agent-child-slice.ts": { kind: "policy", reason: `${RUN}; wraps the agent child in systemd-run` },
  "packages/adapter-utils/src/child-stdin.ts": { kind: "unreachable", reason: "type-only import" },
  "packages/adapter-utils/src/execution-target.ts": { kind: "policy", reason: RUN },
  "packages/adapter-utils/src/github-launcher.ts": { kind: "policy", reason: `${RUN}; launcher inside the agent child` },
  "packages/adapter-utils/src/git-workspace-sync.ts": { kind: "unreachable", reason: GIT },
  "packages/adapter-utils/src/local-process-sandbox.ts": { kind: "policy", reason: RUN },
  "packages/adapter-utils/src/sandbox-managed-runtime.ts": { kind: "policy", reason: `${RUN}; ${GIT}` },
  "packages/adapter-utils/src/server-utils.ts": { kind: "policy", reason: `${RUN}; runChildProcess used by local adapters` },
  "packages/adapter-utils/src/ssh.ts": { kind: "policy", reason: `${RUN}; ssh without its own key is classified as host (H13)` },
  "packages/adapter-utils/src/test-support/mcp-isolation-harness.ts": { kind: "unreachable", reason: "test harness, not imported by server code" },
  "packages/adapter-utils/src/workspace-git-stream.ts": { kind: "unreachable", reason: GIT },
  "server/src/adapters/cursor-models.ts": { kind: "policy", reason: "H7 model list: routes/agents.ts answers the static list for a not-allowed organization" },
  "server/src/adapters/utils.ts": { kind: "unreachable", reason: "type-only import" },
  "server/src/config.ts": { kind: "unreachable", reason: "server start-up: tailscale ip lookup" },
  "server/src/instrumentation.ts": { kind: "unreachable", reason: "server start-up: git revision for traces" },
  "server/src/lib/agent-runner-platform.ts": { kind: "unreachable", reason: "fixed getconf probe" },
  "server/src/routes/adapters.ts": { kind: "unreachable", reason: "npm install/uninstall behind assertInstanceAdmin; wslpath for a fixed path" },
  "server/src/routes/board-chat.ts": { kind: "unreachable", reason: "H11: board chat requires deploymentMode local_trusted (board-chat-route-feature-flag.test.ts)" },
  "server/src/routes/execution-workspaces.ts": { kind: "unreachable", reason: "workspace repair runs the fixed Paperclip CLI reseed, no company command" },
  "server/src/server-info.ts": { kind: "unreachable", reason: "server lifecycle: fixed version probe" },
  "server/src/services/agent-directory-probe.ts": { kind: "unreachable", reason: "fixed node probe program" },
  "server/src/services/agent-instruction-working-copies.ts": { kind: "unreachable", reason: "fixed node program for git excludes" },
  "server/src/services/company-portability.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/connectors/slack/evals/run-regressions.mjs": { kind: "unreachable", reason: "developer eval script, run by hand, not imported by the server" },
  "server/src/services/execution-workspace-repositories.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/execution-workspaces.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/fresh-workspace-seed.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/git-restore-point.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/git-workspace-restoration.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/heartbeat.ts": { kind: "policy", reason: RUN },
  "server/src/services/heartbeat/workspaces.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/hot-restart.ts": { kind: "unreachable", reason: "server lifecycle" },
  "server/src/services/isolated-remote-workspace-source.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/isolated-repository-rehome.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/local-ai-browser-login.ts": { kind: "unreachable", reason: "local AI browser login: refused unless localAiLoginSupported (local-ai-login-policy.ts)" },
  "server/src/services/local-service-supervisor.ts": { kind: "unreachable", reason: "fixed ps/lsof/netstat probes" },
  "server/src/services/managed-repository-checkout.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/native-runtime/artifact-transfer.ts": { kind: "unreachable", reason: "fixed node transfer program" },
  "server/src/services/native-runtime/native-codex-runner.ts": { kind: "policy", reason: RUN },
  "server/src/services/native-runtime/native-runner-file-handoff.ts": { kind: "unreachable", reason: "fixed lsof probe" },
  "server/src/services/native-runtime/native-session-executor.ts": { kind: "policy", reason: `${RUN}; retained cleanup checks companyMayUseHostAiLogin (H10)` },
  "server/src/services/native-runtime/native-workspace-owner-stop-proof.ts": { kind: "unreachable", reason: "fixed process probes" },
  "server/src/services/native-runtime/runner-bridge-tools.ts": { kind: "policy", reason: RUN },
  "server/src/services/nested-clone-migration.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/nested-repository-worktrees.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/persisted-workspace-source.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/photon/media.ts": { kind: "unreachable", reason: "fixed node media program" },
  "server/src/services/plugin-loader.ts": { kind: "unreachable", reason: "H12: plugin install is instance-admin only" },
  "server/src/services/plugin-worker-manager.ts": { kind: "unreachable", reason: "H12: plugin workers of admin-installed plugins" },
  "server/src/services/railway-ssh.ts": { kind: "unreachable", reason: "fixed /usr/bin/ssh to the cloud deployment instance" },
  "server/src/services/remote-workspace-files.ts": { kind: "unreachable", reason: "fixed node program for remote workspace files" },
  "server/src/services/remote-workspace-migration-git.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/remote-workspace-readonly-inventory.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/remote-workspace-snapshot-archive.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/remote-workspace-transport.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/repository-object-cache.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/runtime-exposure/tailscale-hostname.ts": { kind: "unreachable", reason: "fixed tailscale status probe" },
  "server/src/services/skill-source-git-snapshot.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/smoke-lab.ts": { kind: "unreachable", reason: "fixed smoke fixture program" },
  "server/src/services/systemd-notify.ts": { kind: "unreachable", reason: "server lifecycle" },
  "server/src/services/tool-gateway.ts": { kind: "policy", reason: "H5: local stdio start checks companyMayUseHostAiLogin" },
  "server/src/services/workspace-compaction.ts": { kind: "unreachable", reason: GIT },
  "server/src/services/workspace-instance-cleanup.ts": { kind: "unreachable", reason: "fixed ps probe" },
  "server/src/services/workspace-runtime.ts": { kind: "policy", reason: "H3/H4: assertCompanyAllowsHostCommands before provision, cleanup, jobs and runtime services" },
  "server/src/version.ts": { kind: "unreachable", reason: "server lifecycle: fixed version probe" },
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SCAN_ROOTS = ["server/src", "packages/adapter-utils/src"];
const PROGRAM_START_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](?:node:)?child_process["']|(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']execa["']/m;

function isTestSource(relative: string): boolean {
  return /\.(test|spec)\.[cm]?tsx?$/.test(relative) || /\.test-fixture\.[cm]?tsx?$/.test(relative) || relative.split("/").includes("__tests__");
}

function scanHostProgramStartFiles(root = REPO_ROOT): string[] {
  const found: string[] = [];
  const walk = (relativeDir: string) => {
    for (const entry of readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
      const relative = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") walk(relative);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") && !isTestSource(relative)) {
        if (PROGRAM_START_IMPORT.test(readFileSync(path.join(root, relative), "utf8"))) found.push(relative);
      }
    }
  };
  for (const scanRoot of SCAN_ROOTS) walk(scanRoot);
  return found.sort();
}

describe("host program start scan (PAR-16383 N12)", () => {
  it("lists every file that can start a program, each with a classification", () => {
    const found = scanHostProgramStartFiles();
    const listed = Object.keys(HOST_PROGRAM_START_FILES).sort();
    // A new entry here: decide whether the host AI login policy must check it, then classify it above.
    expect(found.filter((file) => !listed.includes(file)), "unclassified program-start files").toEqual([]);
    // A stale entry: the file no longer starts programs or moved.
    expect(listed.filter((file) => !found.includes(file)), "stale entries").toEqual([]);
    for (const [file, entry] of Object.entries(HOST_PROGRAM_START_FILES)) {
      expect(entry.reason.trim().length, file).toBeGreaterThan(5);
    }
  });

  it.each([
    ["static named import", `import { spawn } from "node:child_process";`],
    ["bare module name", `import cp from 'child_process';`],
    ["namespace import", `import * as cp from "node:child_process";`],
    ["side-effect import", `import "node:child_process";`],
    ["dynamic import", `const cp = await import("node:child_process");`],
    ["require", `const cp = require("child_process");`],
    ["execa", `import { execa } from "execa";`],
  ])("detects a %s", (_name, source) => {
    expect(PROGRAM_START_IMPORT.test(source)).toBe(true);
  });

  it("ignores unrelated modules", () => {
    expect(PROGRAM_START_IMPORT.test(`import { readFile } from "node:fs/promises";`)).toBe(false);
    expect(PROGRAM_START_IMPORT.test(`const name = "child_process_helper";`)).toBe(false);
  });
});
