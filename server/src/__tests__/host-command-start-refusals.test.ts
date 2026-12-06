/**
 * PAR-16742 (PAR-16389 item 4): host-executed commands refuse to start in an
 * organization whose `host_ai_login_allowed` flag is false and start normally in an
 * allowed organization. That production callers pass the database handle is
 * pinned by `host-command-db-call-sites.test.ts`.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb } from "@paperclipai/db";
import { HOST_COMMANDS_NOT_ALLOWED_CODE } from "@paperclipai/shared";
import {
  cleanupExecutionWorkspaceArtifacts,
  realizeExecutionWorkspace,
  resetRuntimeServicesForTests,
  runWorkspaceJobForControl,
  startRuntimeServicesForWorkspaceControl,
  type RealizedExecutionWorkspace,
} from "../services/workspace-runtime.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const execFileAsync = promisify(execFile);
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping host-command start refusal tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", ["-C", cwd, ...args], { cwd });
}

async function createTempRepo() {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-host-cmd-repo-"));
  await runGit(repoRoot, ["init", "--initial-branch", "main"]);
  await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "hello\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
  return repoRoot;
}

function buildWorkspace(cwd: string): RealizedExecutionWorkspace {
  return {
    baseCwd: cwd,
    source: "project_primary",
    projectId: null,
    workspaceId: null,
    repoUrl: null,
    repoRef: "HEAD",
    strategy: "project_primary",
    cwd,
    branchName: null,
    branchCreatedByRuntime: false,
    worktreePath: null,
    warnings: [],
    created: false,
  };
}

function expectHttpCode(error: unknown, status: number, code: string) {
  const details = error as { status?: number; details?: { code?: unknown } };
  expect(details?.status).toBe(status);
  expect(details?.details?.code).toBe(code);
}

describeEmbeddedPostgres("host-command start refusals (PAR-16742)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let allowedCompanyId = "";
  let blockedCompanyId = "";
  const tempDirs: string[] = [];
  const previousPaperclipHome = process.env.PAPERCLIP_HOME;
  const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

  async function tempDir(prefix: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-host-command-refusals-");
    db = createDb(tempDb.connectionString);
    process.env.PAPERCLIP_HOME = await tempDir("paperclip-host-cmd-home-");
    process.env.PAPERCLIP_INSTANCE_ID = `host-cmd-${randomUUID()}`;
    allowedCompanyId = randomUUID();
    blockedCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: allowedCompanyId, name: "Allowed org", issuePrefix: "HCA", hostAiLoginAllowed: true },
      { id: blockedCompanyId, name: "Blocked org", issuePrefix: "HCB", hostAiLoginAllowed: false },
    ]);
  }, 60_000);

  afterEach(async () => {
    await resetRuntimeServicesForTests({ terminateProcesses: true });
  });

  afterAll(async () => {
    await resetRuntimeServicesForTests({ terminateProcesses: true });
    if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousPaperclipHome;
    if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
    await tempDb?.cleanup();
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  describe("(a) workspace provision command", () => {
    async function realizeWithProvision(input: { companyId: string; provision: boolean }) {
      const repoRoot = await createTempRepo();
      tempDirs.push(repoRoot);
      const marker = path.join(await tempDir("paperclip-host-cmd-marker-"), "provisioned");
      const promise = realizeExecutionWorkspace({
        db,
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: null,
          workspaceId: null,
          repoUrl: null,
          repoRef: "HEAD",
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
            ...(input.provision ? { provisionCommand: `touch ${shellQuote(marker)}` } : {}),
          },
        },
        issue: { id: randomUUID(), identifier: `HC-${randomUUID().slice(0, 6)}`, title: "Host command guard" },
        agent: { id: null, name: "Board", companyId: input.companyId },
      });
      return { promise, marker };
    }

    it("does not run in a not-allowed organization", async () => {
      const { promise, marker } = await realizeWithProvision({ companyId: blockedCompanyId, provision: true });
      const error = await promise.then(() => null, (caught: unknown) => caught);
      expectHttpCode(error, 403, HOST_COMMANDS_NOT_ALLOWED_CODE);
      expect(existsSync(marker)).toBe(false);
    });

    it("runs in an allowed organization (positive control)", async () => {
      const { promise, marker } = await realizeWithProvision({ companyId: allowedCompanyId, provision: true });
      await expect(promise).resolves.toMatchObject({ strategy: "git_worktree" });
      expect(existsSync(marker)).toBe(true);
    });


    it("default workspace set-up without a custom command still works in a not-allowed organization", async () => {
      const { promise } = await realizeWithProvision({ companyId: blockedCompanyId, provision: false });
      const realized = await promise;
      expect(realized.strategy).toBe("git_worktree");
      expect(existsSync(realized.cwd)).toBe(true);
    });
  });

  describe("(b) runtime service", () => {
    async function startService(input: { companyId: string; runtimeProvision?: boolean }) {
      const workspaceRoot = await tempDir("paperclip-host-cmd-service-");
      const marker = path.join(workspaceRoot, "service-started");
      const provisionMarker = path.join(workspaceRoot, "runtime-provisioned");
      const nodeCommand = shellQuote(process.execPath);
      const script = [
        "const fs=require('node:fs');",
        "const http=require('node:http');",
        `fs.writeFileSync(${JSON.stringify(marker)},'x');`,
        "http.createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT),'127.0.0.1');",
      ].join("");
      const promise = startRuntimeServicesForWorkspaceControl({
        db,
        actor: { id: null, name: "Board", companyId: input.companyId },
        issue: null,
        workspace: { ...buildWorkspace(workspaceRoot), source: "agent_home" },
        config: {
          ...(input.runtimeProvision ? { runtimeProvisionCommand: `touch ${shellQuote(provisionMarker)}` } : {}),
          workspaceRuntime: {
            services: [{
              name: "web",
              command: `${nodeCommand} -e ${shellQuote(script)}`,
              port: { type: "auto" },
              readiness: { type: "http", urlTemplate: "http://127.0.0.1:{{port}}", timeoutSec: 10, intervalMs: 100 },
              lifecycle: "shared",
              reuseScope: "agent",
              stopPolicy: { type: "manual" },
            }],
          },
        },
        adapterEnv: {},
      });
      return { promise, marker, provisionMarker };
    }

    it("does not start in a not-allowed organization", async () => {
      const { promise, marker } = await startService({ companyId: blockedCompanyId });
      const error = await promise.then(() => null, (caught: unknown) => caught);
      expectHttpCode(error, 403, HOST_COMMANDS_NOT_ALLOWED_CODE);
      expect(existsSync(marker)).toBe(false);
    });

    it("starts in an allowed organization (positive control)", async () => {
      const { promise, marker } = await startService({ companyId: allowedCompanyId });
      const services = await promise;
      expect(services).toHaveLength(1);
      expect(services[0]?.status).toBe("running");
      expect(existsSync(marker)).toBe(true);
    }, 30_000);

    it("does not run the runtime provision command in a not-allowed organization", async () => {
      const { promise, marker, provisionMarker } = await startService({ companyId: blockedCompanyId, runtimeProvision: true });
      const error = await promise.then(() => null, (caught: unknown) => caught);
      expectHttpCode(error, 403, HOST_COMMANDS_NOT_ALLOWED_CODE);
      expect(existsSync(provisionMarker)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    });

    it("runs the runtime provision command in an allowed organization (positive control)", async () => {
      const { promise, marker, provisionMarker } = await startService({ companyId: allowedCompanyId, runtimeProvision: true });
      await promise;
      expect(existsSync(provisionMarker)).toBe(true);
      expect(existsSync(marker)).toBe(true);
    }, 30_000);

  });

  describe("(c) workspace job", () => {
    async function runJob(input: { companyId: string }) {
      const workspaceRoot = await tempDir("paperclip-host-cmd-job-");
      const marker = path.join(workspaceRoot, "job-ran");
      const promise = runWorkspaceJobForControl({
        db,
        actor: { id: null, name: "Board", companyId: input.companyId },
        issue: null,
        workspace: buildWorkspace(workspaceRoot),
        command: { name: "touch marker", kind: "job", command: `touch ${shellQuote(marker)}` },
      });
      return { promise, marker };
    }

    it("does not run in a not-allowed organization", async () => {
      const { promise, marker } = await runJob({ companyId: blockedCompanyId });
      const error = await promise.then(() => null, (caught: unknown) => caught);
      expectHttpCode(error, 403, HOST_COMMANDS_NOT_ALLOWED_CODE);
      expect(existsSync(marker)).toBe(false);
    });

    it("runs in an allowed organization (positive control)", async () => {
      const { promise, marker } = await runJob({ companyId: allowedCompanyId });
      await promise;
      expect(existsSync(marker)).toBe(true);
    });

  });

  describe("(e) workspace cleanup command", () => {
    async function cleanup(input: { companyId: string }) {
      const workspaceRoot = await tempDir("paperclip-host-cmd-cleanup-");
      const marker = path.join(await tempDir("paperclip-host-cmd-cleanup-marker-"), "cleaned");
      const promise = cleanupExecutionWorkspaceArtifacts({
        db,
        workspace: {
          id: randomUUID(),
          companyId: input.companyId,
          cwd: workspaceRoot,
          providerType: "local_fs",
          providerRef: null,
          branchName: null,
          repoUrl: null,
          baseRef: null,
          projectId: null,
          projectWorkspaceId: null,
          sourceIssueId: null,
          metadata: null,
        },
        cleanupCommand: `touch ${shellQuote(marker)}`,
      });
      return { promise, marker };
    }

    it("does not run in a not-allowed organization", async () => {
      const { promise, marker } = await cleanup({ companyId: blockedCompanyId });
      const error = await promise.then(() => null, (caught: unknown) => caught);
      expectHttpCode(error, 403, HOST_COMMANDS_NOT_ALLOWED_CODE);
      expect(existsSync(marker)).toBe(false);
    });

    it("runs in an allowed organization (positive control)", async () => {
      const { promise, marker } = await cleanup({ companyId: allowedCompanyId });
      await promise;
      expect(existsSync(marker)).toBe(true);
    });
  });
});
