import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, projects, toolPolicies, toolProfileBindings, toolProfiles,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { findBinarySpillCandidates } from "../services/tool-gateway-binary-spill.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import type { StorageService } from "../storage/types.js";
import { assetRoutes } from "../routes/assets.js";
import { errorHandler } from "../middleware/index.js";
import { MP4_VIDEO_BRANDS, SNIFF_MIME_TYPES, sniffFileType, uploadFilename } from "../../../packages/plugins/plugin-mailbox/src/gmail/sniff.js";
import { MAILBOX_DRAFT_SKILL, SKILLS } from "../../../packages/plugins/plugin-mailbox/src/skills.js";
import { MAILBOX_TOOLS } from "../../../packages/plugins/plugin-mailbox/src/tools.js";

// PAR-17479: the Mailbox `get-attachment` file mode through the real gateway
// entry. The plugin dispatcher is a stub that returns the shape `getAttachment`
// returns with `file: true` (built with the plugin's own sniff.ts).

const TOOL = "partnersinbiz.mailbox:get-attachment";
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function sample(head: number[] | string, size: number) {
  const bytes = randomBytes(size);
  bytes.set(typeof head === "string" ? Buffer.from(head, "latin1") : head);
  return bytes;
}
const ftyp = (brand: string, size: number) => {
  const bytes = randomBytes(size);
  bytes.set([0, 0, 0, 24]);
  bytes.set(Buffer.from(`ftyp${brand}`, "latin1"), 4);
  return bytes;
};

/** What the worker returns for `get-attachment` with `file: true`. */
function fileModeResult(bytes: Buffer, filename = "IMG_0001") {
  const sniffed = sniffFileType(bytes)!;
  const file = { filename: uploadFilename(filename, sniffed), mimeType: sniffed.mimeType, data: bytes.toString("base64") };
  return {
    pluginId: "partnersinbiz.mailbox",
    toolName: "get-attachment",
    result: {
      content: `${filename} (application/octet-stream, ${bytes.length} bytes), file returned for saving`,
      data: { messageId: "gm_1", attachmentId: "att-1", filename, mime: "application/octet-stream", bytes: bytes.length, url: null, urlExpiresAt: null, text: null, note: null, file },
    },
  };
}

type Out = { status: string; result: { savedFiles?: Array<{ artifactId: string; byteSize: number; contentType: string }>; result: { content: string; data: { file: { filename: string; mimeType: string; data: string } } } } };

/** The recipe's jq paths, evaluated on the real response. */
const at = (value: unknown, jqPath: string) => jqPath.replace(/^\./, "").split(".").reduce<unknown>((node, part) => {
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(part)!;
  const next = (node as Record<string, unknown> | undefined)?.[m[1]!];
  return m[2] === undefined ? next : (next as unknown[] | undefined)?.[Number(m[2])];
}, value);

describe("signature drift guard", () => {
  it("every type file mode accepts is one the gateway spills (300 KB sample)", () => {
    const samples: Array<[string, Buffer]> = [
      ["image/jpeg", sample([0xff, 0xd8, 0xff, 0xe0], 300_000)],
      ["image/png", sample(PNG_HEAD, 300_000)],
      ["image/gif", sample("GIF89a", 300_000)],
      ["image/webp", sample("RIFF\0\0\0\0WEBP", 300_000)],
      ["application/pdf", sample("%PDF-1.7", 300_000)],
      ["video/mp4", ftyp("isom", 300_000)],
      ["audio/mpeg", sample("ID3", 300_000)],
      ["audio/ogg", sample("OggS", 300_000)],
      ["audio/wav", sample("RIFF\0\0\0\0WAVE", 300_000)],
    ];
    expect(samples.map(([mime]) => mime).sort()).toEqual([...SNIFF_MIME_TYPES].sort());
    for (const [mime, bytes] of samples) {
      expect(sniffFileType(bytes)?.mimeType).toBe(mime);
      const candidates = findBinarySpillCandidates({ file: { filename: "x", mimeType: mime, data: bytes.toString("base64") } });
      expect(candidates, mime).toHaveLength(1);
    }
  });

  it("MP4 brands are a subset of the gateway's ftyp rule and the rest of ftyp is refused", () => {
    for (const brand of MP4_VIDEO_BRANDS) expect(sniffFileType(ftyp(brand, 64))?.mimeType).toBe("video/mp4");
    for (const brand of ["heic", "M4A ", "qt  ", "3gp4", "avif"]) expect(sniffFileType(ftyp(brand, 64))).toBeNull();
  });

  it("the tool and the recipe match what the gateway reads", () => {
    expect(MAILBOX_TOOLS.find((t) => t.name === "get-attachment")!.timeoutMs).toBe(60_000);
    const recipe = SKILLS[0]!.files!.find((f) => f.path === "references/attachment-file.md")!.content;
    expect(MAILBOX_DRAFT_SKILL).toContain("references/attachment-file.md");
    for (const jqPath of [".result.savedFiles[0].artifactId", ".result.result.data.file.filename", ".result.result.data.file.mimeType", ".result.result.data.file.data"]) expect(recipe).toContain(jqPath);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("Mailbox get-attachment file mode through the tool gateway", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let storageDir = "";
  const storage = () => createStorageService(createLocalDiskStorageProvider(storageDir));

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mailbox-file-spill-");
    db = createDb(tempDb.connectionString);
    storageDir = mkdtempSync(path.join(tmpdir(), "mailbox-file-spill-"));
  }, 60_000);
  afterAll(async () => {
    await tempDb?.cleanup();
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function fixture(bytes: Buffer, options: { endRunDuringCall?: boolean; noRun?: boolean; storage?: StorageService } = {}) {
    const [company] = await db.insert(companies).values({ name: `Mailbox ${randomUUID()}`, issuePrefix: `MF${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    const companyId = company!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: `Agent ${randomUUID()}`, role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Mailbox" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, projectId: project!.id, title: "Mailbox", status: "in_progress", assigneeAgentId: agent!.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent!.id, invocationSource: "assignment", status: "running", issueId: issue!.id, contextSnapshot: { issueId: issue!.id, projectId: project!.id } }).returning();
    const [profile] = await db.insert(toolProfiles).values({ companyId, profileKey: `all-${randomUUID()}`, name: "All", defaultAction: "allow" }).returning();
    await db.insert(toolProfileBindings).values({ companyId, profileId: profile!.id, targetType: "agent", targetId: agent!.id });
    await db.insert(toolPolicies).values({ companyId, name: "Allow mailbox", policyType: "allow", selectors: { toolName: TOOL }, priority: 1 });
    const dispatcher: PluginToolDispatcher = {
      initialize: async () => {},
      teardown: () => {},
      listToolsForAgent: () => [{ name: TOOL, displayName: "Get an attachment", description: "Fixture.", parametersSchema: { type: "object" }, pluginId: "partnersinbiz.mailbox", timeoutMs: 60_000 }],
      getTool: () => null,
      executeTool: async () => {
        // The run ends while the tool runs, as in the gateway's own spill test.
        if (options.endRunDuringCall) await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run!.id));
        return fileModeResult(bytes);
      },
      registerPluginTools: () => {},
      unregisterPluginTools: () => {},
      toolCount: () => 1,
      getRegistry: () => { throw new Error("not implemented"); },
    };
    const gateway = createToolGatewayService(db, { pluginToolDispatcher: dispatcher, toolActionSigningSecret: "mailbox-file-spill-secret", storage: options.storage ?? storage() });
    const session = await gateway.createSession({ companyId, agentId: agent!.id, runId: run!.id });
    // A named gateway's token is a session with no agent and no run.
    let sessionToken = session.token;
    if (options.noRun) {
      const named = await gateway.createNamedGateway({ companyId, body: { name: "No run", profileId: profile!.id, agentId: agent!.id } });
      const created = await gateway.createNamedGatewayToken({ companyId, gatewayId: named.id, body: { name: "No run", clientLabel: "No run", ownerNote: "" } });
      sessionToken = (created as unknown as { token: string }).token;
    }
    const call = async () => await gateway.executeTool({ sessionToken, tool: TOOL, parameters: { messageId: "gm_1", attachmentId: "att-1", file: true } }) as unknown as Out;
    return { companyId, agent: agent!, run: run!, call };
  }

  function assetApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", assetRoutes(db, storage()));
    app.use(errorHandler);
    return app;
  }

  it("saves a 300 KB PNG as a run file the run's agent reads back byte for byte", async () => {
    const bytes = sample(PNG_HEAD, 300_000);
    const f = await fixture(bytes);
    const out = await f.call();
    expect(out.status).toBe("completed");
    expect(out.result.savedFiles).toHaveLength(1);
    const artifactId = at(out, ".result.savedFiles[0].artifactId") as string;
    expect(artifactId).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.result.savedFiles![0]).toMatchObject({ contentType: "image/png", byteSize: 300_000 });
    expect(at(out, ".result.result.data.file.filename")).toBe("IMG_0001.png");
    expect(at(out, ".result.result.data.file.mimeType")).toBe("image/png");
    expect(at(out, ".result.result.data.file.data")).toMatch(/^\[Paperclip saved this file/);
    expect(JSON.stringify(out)).not.toContain(bytes.toString("base64").slice(0, 64));

    const actor: Express.Request["actor"] = { type: "agent", agentId: f.agent.id, companyId: f.companyId, runId: f.run.id, keyScope: { kind: "standard" }, source: "agent_jwt" };
    const res = await request(assetApp(actor)).get(`/api/assets/${artifactId}/content`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(createHash("sha256").update(res.body as Buffer).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect((res.body as Buffer).equals(bytes)).toBe(true);
  }, 60_000);

  it("returns a 100 KB PNG inline with no savedFiles", async () => {
    const bytes = sample(PNG_HEAD, 100_000);
    const out = await (await fixture(bytes)).call();
    expect(out.result.savedFiles).toBeUndefined();
    expect(at(out, ".result.result.data.file.data")).toBe(bytes.toString("base64"));
  }, 60_000);

  it("withholds the bytes when the run is not running", async () => {
    const bytes = sample(PNG_HEAD, 300_000);
    const f = await fixture(bytes, { endRunDuringCall: true });
    const out = await f.call();
    expect(out.status).toBe("completed");
    expect(out.result.savedFiles).toBeUndefined();
    expect(String(at(out, ".result.result.data.file.data"))).toMatch(/^\[Paperclip withheld/);
    expect(JSON.stringify(out)).not.toContain(bytes.toString("base64").slice(0, 64));
  }, 60_000);

  it("refuses a session with no run", async () => {
    const f = await fixture(sample(PNG_HEAD, 300_000), { noRun: true });
    await expect(f.call()).rejects.toMatchObject({ reasonCode: "agent_context_required" });
  }, 60_000);

  it("withholds with the failed note when capture fails", async () => {
    const failing: StorageService = { ...storage(), putFile: async () => { throw new Error("disk gone"); } };
    const f = await fixture(sample(PNG_HEAD, 300_000), { storage: failing });
    const out = await f.call();
    expect(out.status).toBe("completed");
    expect(out.result.savedFiles).toBeUndefined();
    const data = String(at(out, ".result.result.data.file.data"));
    expect(data).toMatch(/^\[Paperclip withheld this file/);
    expect(data).toContain("file capture failed");
  }, 60_000);
});
