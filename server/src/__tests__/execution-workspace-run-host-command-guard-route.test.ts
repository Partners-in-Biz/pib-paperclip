/**
 * PAR-16742: the execution-workspace "run" route makes the persisted workspace
 * available before it runs a job. That step can run the workspace provision
 * command on the host, so it must carry the database handle and refuse in an
 * organization that may not run host commands, even if the route-level
 * authorization was passed (it is mocked here to isolate the service guard).
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, executionWorkspaces, projects } from "@paperclipai/db";
import { HOST_COMMANDS_NOT_ALLOWED_CODE } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const execFileAsync = promisify(execFile);

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));
const mockAccessService = vi.hoisted(() => ({ decide: vi.fn(async () => ({ allowed: true })) }));
const mockRecordOperation = vi.hoisted(() => vi.fn());
const mockWorkspaceOperationService = vi.hoisted(() => ({
  createRecorder: vi.fn(() => ({
    attachExecutionWorkspaceId: vi.fn(),
    recordOperation: mockRecordOperation,
  })),
  assertRuntimeControlAvailable: vi.fn(async () => undefined),
  reconcileStaleRuntimeControlOperations: vi.fn(async () => ({ reconciled: 0, operationIds: [] })),
  listForExecutionWorkspace: vi.fn(async () => []),
}));
const mockAssertCanManage = vi.hoisted(() => vi.fn());
const ensureAvailableSpy = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", async () => {
  const leases = await import("../services/workspace-runtime-leases.js");
  return {
    accessService: () => mockAccessService,
    executionWorkspaceService: () => mockExecutionWorkspaceService,
    heartbeatService: () => ({}),
    logActivity: vi.fn(),
    workspaceOperationService: () => mockWorkspaceOperationService,
    workspaceRuntimeLeaseService: leases.workspaceRuntimeLeaseService,
    LEASED_WORKSPACE_RUNTIME_ACTIONS: leases.LEASED_WORKSPACE_RUNTIME_ACTIONS,
  };
});

vi.mock("../services/environment-runtime.js", () => ({
  environmentRuntimeService: () => ({ destroyReusableSandboxLeases: vi.fn() }),
}));

vi.mock("../services/workspace-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/workspace-runtime.js")>();
  return {
    ...actual,
    ensurePersistedExecutionWorkspaceAvailable: (input: Parameters<typeof actual.ensurePersistedExecutionWorkspaceAvailable>[0]) => {
      ensureAvailableSpy(input);
      return actual.ensurePersistedExecutionWorkspaceAvailable(input);
    },
  };
});

vi.mock("../routes/workspace-runtime-service-authz.js", () => ({
  assertCanManageExecutionWorkspaceRuntimeServices: mockAssertCanManage,
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping execution workspace host-command route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", ["-C", cwd, ...args], { cwd });
}

describeEmbeddedPostgres("execution workspace run route host-command guard (PAR-16742)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs: string[] = [];
  let companyId = "";
  let agentId = "";
  let executionWorkspaceId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-host-command-route-");
    db = createDb(tempDb.connectionString);
    // Warm the route module graph here so the first test does not pay for it.
    await import("../routes/execution-workspaces.js");
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({ allowed: true } as never);
    mockAssertCanManage.mockImplementation(async () => ({
      actorType: "agent",
      agentId,
      runId: null,
      issueId: null,
    }));
    mockRecordOperation.mockImplementation(async (input: {
      run: () => Promise<unknown>;
      admit?: (publish: () => Promise<void>) => Promise<void>;
    }) => {
      // The control operation has an admit step; nested command operations
      // (provision, job) recorded through the same recorder do not.
      if (input.admit) await input.admit(async () => undefined);
      await input.run();
      return { id: randomUUID(), status: "succeeded" };
    });
    mockExecutionWorkspaceService.update.mockResolvedValue({ id: executionWorkspaceId } as never);
  });

  afterEach(async () => {
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function seed(hostAiLoginAllowed: boolean) {
    companyId = randomUUID();
    agentId = randomUUID();
    executionWorkspaceId = randomUUID();
    const projectId = randomUUID();

    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-run-guard-repo-"));
    const markerDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-run-guard-marker-"));
    tempDirs.push(repoRoot, markerDir);
    await runGit(repoRoot, ["init", "--initial-branch", "main"]);
    await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
    await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "hello\n", "utf8");
    await runGit(repoRoot, ["add", "README.md"]);
    await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", "guard-branch");
    await runGit(repoRoot, ["worktree", "add", "-b", "guard-branch", worktreePath, "main"]);

    const provisionMarker = path.join(markerDir, "provisioned");
    const jobMarker = path.join(markerDir, "job-ran");
    const config = {
      provisionCommand: `touch ${shellQuote(provisionMarker)}`,
      workspaceRuntime: {
        jobs: [{ id: "touch-job", name: "Touch job", command: `touch ${shellQuote(jobMarker)}` }],
      },
    };

    await db.insert(companies).values({
      id: companyId,
      name: hostAiLoginAllowed ? "Allowed org" : "Blocked org",
      issuePrefix: `G${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      hostAiLoginAllowed,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Lane", status: "in_progress" });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Guarded workspace",
      status: "active",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "guard-branch",
      baseRef: "main",
    });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer" });

    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: executionWorkspaceId,
      companyId,
      projectId: null,
      projectWorkspaceId: null,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Guarded workspace",
      status: "active",
      cwd: worktreePath,
      repoUrl: null,
      baseRef: "main",
      branchName: "guard-branch",
      providerType: "git_worktree",
      providerRef: worktreePath,
      config,
      metadata: null,
      runtimeServices: [],
    } as never);

    return { provisionMarker, jobMarker };
  }

  async function createApp() {
    const [{ executionWorkspaceRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/execution-workspaces.js"),
      import("../middleware/index.js"),
    ]);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "agent",
        agentId,
        companyId,
        source: "agent_key",
        runId: null,
      };
      next();
    });
    app.use("/api", executionWorkspaceRoutes(db as never));
    app.use(errorHandler);
    return app;
  }

  it("refuses the provision command and the job in a not-allowed organization", { timeout: 30_000 }, async () => {
    const { provisionMarker, jobMarker } = await seed(false);
    const app = await createApp();

    const res = await request(app)
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-commands/run`)
      .send({ workspaceCommandId: "touch-job" });

    expect(res.status).toBe(403);
    expect(res.body.details?.code ?? res.body.code).toBe(HOST_COMMANDS_NOT_ALLOWED_CODE);
    expect(ensureAvailableSpy).toHaveBeenCalledWith(expect.objectContaining({ db: expect.anything() }));
    expect(existsSync(provisionMarker)).toBe(false);
    expect(existsSync(jobMarker)).toBe(false);
  });

  it("runs the provision command and the job in an allowed organization (positive control)", { timeout: 30_000 }, async () => {
    const { provisionMarker, jobMarker } = await seed(true);
    const app = await createApp();

    const res = await request(app)
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-commands/run`)
      .send({ workspaceCommandId: "touch-job" });

    expect(res.status).toBe(200);
    expect(ensureAvailableSpy).toHaveBeenCalledWith(expect.objectContaining({ db: expect.anything() }));
    expect(existsSync(provisionMarker)).toBe(true);
    expect(existsSync(jobMarker)).toBe(true);
  });
});
