import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, pluginCompanySettings, plugins } from "@paperclipai/db";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

/**
 * PAR-16389 (plan PAR-16383 rev 2, H9): voice prewarm starts a `hermes_local`
 * process with the host Hermes home outside the run path, so it checks the
 * organization's host AI login flag itself, before the start and again in the
 * recheck just before the process opens.
 */
const adapter = vi.hoisted(() => ({ prewarm: vi.fn(), host: { size: () => 0 } as unknown }));
vi.mock("@paperclipai/hermes-paperclip-adapter/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/hermes-paperclip-adapter/server")>()),
  voiceSessionHost: () => adapter.host,
  prewarmHermesVoiceCall: adapter.prewarm,
}));
const { prewarmVoiceCall } = await import("../services/heartbeat/voice-warm.js");

const support = recoveryPostgresSupport;
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping voice prewarm host AI login tests: ${support.reason}`);

describePostgres("voice prewarm and the host AI login flag", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  const deps = () => ({ readVoiceFlag: async () => true, cache: { instructions: new Map() } as never });

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("host-ai-login-voice-");
    db = createDb(temporary.connectionString);
  }, 60_000);
  afterEach(() => { adapter.prewarm.mockReset(); });
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seed(allowed: boolean) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Voice fixture", issuePrefix: `V${companyId.slice(0, 6)}`, hostAiLoginAllowed: allowed });
    await db.insert(agents).values({ id: agentId, companyId, name: "Voice agent", adapterType: "hermes_local", status: "idle", adapterConfig: {} });
    return { companyId, agentId, chatId: randomUUID(), userId: `voice-user-${companyId}` };
  }

  it("starts the warm process for an allowed organization (positive control)", async () => {
    adapter.prewarm.mockResolvedValue({ status: "warm" });
    const input = await seed(true);
    await expect(prewarmVoiceCall(db, deps(), input)).resolves.toEqual({ status: "warm" });
    expect(adapter.prewarm).toHaveBeenCalledOnce();
  });

  it("starts nothing for a not-allowed organization", async () => {
    const input = await seed(false);
    await expect(prewarmVoiceCall(db, deps(), input)).resolves.toBeNull();
    expect(adapter.prewarm).not.toHaveBeenCalled();
  });

  it("starts nothing when the flag cannot be read", async () => {
    const input = await seed(true);
    const failing = new Proxy(db, {
      get(target, property) {
        if (property === "select") {
          return (fields?: Record<string, unknown>) => fields && "hostAiLoginAllowed" in fields
            ? { from: () => ({ where: () => Promise.reject(new Error("db down")) }) }
            : target.select(fields as never);
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(prewarmVoiceCall(failing, deps(), input)).resolves.toBeNull();
    expect(adapter.prewarm).not.toHaveBeenCalled();
  });

  it("stops at the recheck when the organization is switched off before the process opens", async () => {
    let recheck: (() => Promise<string | null>) | undefined;
    adapter.prewarm.mockImplementation(async (call: { recheck: () => Promise<string | null> }) => { recheck = call.recheck; return { status: "warm" }; });
    const input = await seed(true);
    // Every other recheck gate passes: the voice plugin is set to "profile and warm" for this company.
    const [plugin] = await db.insert(plugins).values({ pluginKey: "partnersinbiz.voice", packageName: "@pib/voice", version: "1.0.0", apiVersion: 1,
      categories: ["automation"], status: "ready", manifestJson: { id: "partnersinbiz.voice", apiVersion: 1, version: "1.0.0",
        displayName: "Voice", description: "Voice fixture", author: "Paperclip", categories: ["automation"], capabilities: [], entrypoints: { worker: "worker.js" } } as never })
      .returning();
    await db.insert(pluginCompanySettings).values({ companyId: input.companyId, pluginId: plugin.id, enabled: true, settingsJson: { voiceRunProfile: "profile_and_warm" } });
    await prewarmVoiceCall(db, deps(), input);
    await expect(recheck!()).resolves.toBeNull();
    await db.update(companies).set({ hostAiLoginAllowed: false }).where(eq(companies.id, input.companyId));
    await expect(recheck!()).resolves.toBe("switched_off");
  });
});
