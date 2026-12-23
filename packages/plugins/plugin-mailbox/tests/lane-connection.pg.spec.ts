/**
 * Connecting, editing and disconnecting a lane mailbox (PAR-22544), through the worker on real Postgres against fake mail servers: who may
 * do it, where the password goes and where it never goes, and that nothing here makes a mailbox send.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { addColdMailbox } from "../src/cold-lane-manage.js";
import { loadMailboxConfig } from "../src/config.js";
import { SqlStore } from "../src/db.js";
import { createEnv } from "../src/gmail/env.js";
import { laneKeyring, openLanePassword, type LaneCredentialRow } from "../src/lane-connection.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { IMAP_HOST, PUBLIC_IP, SMTP_HOST, startFakeMail, type FakeMail } from "./helpers/fake-mail-server.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const servers = vi.hoisted(() => ({ net: undefined as unknown, during: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../src/lane-net.js", async (original) => {
  const real = await original<typeof import("../src/lane-net.js")>();
  return {
    ...real,
    checkLaneSignIn: async (server: Parameters<typeof real.checkLaneSignIn>[0]) => {
      await real.checkLaneSignIn(server, servers.net as Parameters<typeof real.checkLaneSignIn>[1]);
      const during = servers.during;
      servers.during = undefined;
      await during?.();
    },
  };
});
const { default: plugin } = await import("../src/worker.js");

const available = await embeddedAvailable();
const CO = "co-1";
const LANE = "lane@cold.co";
const PASSWORD = "Right-pass-1";
const WRONG = "Wrong-pass-9";
type Actor = { type: "user" | "agent" | "system"; userId?: string; agentId?: string; runId?: string };
const OWNER: Actor = { type: "user", userId: "user-owner" };
const ADMIN: Actor = { type: "user", userId: "user-admin" };
const input = (over: Record<string, unknown> = {}) => ({ address: LANE, smtpHost: SMTP_HOST, imapHost: IMAP_HOST, username: LANE, credentials: { password: PASSWORD }, ...over });

it.runIf(Boolean(process.env.CI) && process.getuid?.() !== 0)("runs its database tests under CI", () => expect(available).toBe(true));

describe.skipIf(!available)("lane connection (real Postgres)", () => {
  let pg: PgHarness;
  let mail: FakeMail;
  let harness: ReturnType<typeof createTestHarness>;
  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pg.client.query(text, params)).rows as T[];
  const act = (key: string, params: Record<string, unknown> = {}, actor: Actor = OWNER) => harness.performAction<Record<string, any>>(key, params, { companyId: CO, actor } as never);
  const connect = async (over: Record<string, unknown> = {}) => (await act("mailbox.lane-connect", input(over))).accountId as string;
  const secrets = () => sql<LaneCredentialRow>(`SELECT * FROM ${NAMESPACE}.lane_credentials ORDER BY account_id`);
  const lane = () => sql(`SELECT address, status, account_id FROM ${NAMESPACE}.cold_mailboxes ORDER BY address`);
  const account = async (id: string) => (await sql(`SELECT * FROM ${NAMESPACE}.accounts WHERE id = $1`, [id]))[0];
  const keyring = async () => laneKeyring(await loadMailboxConfig(harness.ctx, CO));

  beforeAll(async () => {
    pg = await startPg();
    mail = await startFakeMail();
    servers.net = mail.net;
  }, 180_000);

  beforeEach(async () => {
    await pg.reset();
    mail.reset();
    servers.during = undefined;
    harness = createTestHarness({ manifest, config: { publicBaseUrl: "https://paperclip.example.com", encryptionKey: "x".repeat(20) } });
    (harness.ctx as unknown as { db: unknown }).db = pg.db;
    const at = new Date().toISOString();
    const member = (userId: string, membershipRole: string, status = "active") => ({ id: `m-${userId}`, companyId: CO, principalType: "user", principalId: userId, status, membershipRole, grants: [], createdAt: at, updatedAt: at });
    harness.seed({ accessMembers: [member("user-owner", "owner"), member("user-admin", "admin"), member("user-member", "member"), member("user-operator", "operator"), member("user-left", "admin", "suspended")] as never });
    await plugin.definition.setup(harness.ctx);
  });

  afterAll(async () => {
    await mail?.stop();
    await pg?.stop();
  });

  describe("connect", () => {
    it("checks both servers, seals the password in its own table and starts paused", async () => {
      const result = await act("mailbox.lane-connect", input(), ADMIN);
      const id = result.accountId as string;
      expect(mail.logins).toEqual([`smtp:${LANE}`, `imap:${LANE}`]);
      expect(mail.mailCommands).toEqual([]);
      expect(await lane()).toEqual([{ address: LANE, status: "paused", account_id: id }]);
      expect(await account(id)).toMatchObject({ provider: "imap", status: "connected", token_sealed: null, is_default: false, visibility: "private", connected_by_user_id: "user-admin" });
      const [row] = await secrets();
      expect(row).toMatchObject({ account_id: id, smtp_host: SMTP_HOST, imap_host: IMAP_HOST, username: LANE });
      expect(row!.secret_sealed).not.toContain(PASSWORD);
      expect(openLanePassword(row!, await keyring())).toBe(PASSWORD);
      expect((await act("mailbox.lane-connections")).connections).toEqual([{ accountId: id, address: LANE, connected: true, smtpHost: SMTP_HOST, imapHost: IMAP_HOST, username: LANE, loginStopReason: null }]);
    });

    it("pauses a mailbox that was active or removed before", async () => {
      await sql(`INSERT INTO ${NAMESPACE}.cold_mailboxes (id, company_id, address, status) VALUES ('m1', $1, $2, 'active'), ('m2', $1, 'two@cold.co', 'removed')`, [CO, LANE]);
      await connect();
      await connect({ address: "two@cold.co" });
      expect((await lane()).map((row) => row.status)).toEqual(["paused", "paused"]);
    });

    it("adding an address to the lane also starts paused; a person resumes it", async () => {
      const env = createEnv(harness.ctx, new SqlStore(pg.db));
      const box = await addColdMailbox(env, CO, "user-owner", { address: "new@cold.co" });
      expect(box.status).toBe("paused");
      await act("mailbox.cold-lane-resume", { id: box.id });
      expect((await lane())[0]!.status).toBe("active");
      await act("mailbox.cold-lane-remove", { id: box.id });
      expect((await addColdMailbox(env, CO, "user-owner", { address: "new@cold.co" })).status).toBe("paused");
    });

    it("two at once on one address leave one account with one password", async () => {
      const results = await Promise.allSettled([connect(), connect(), connect()]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await sql(`SELECT id FROM ${NAMESPACE}.accounts`)).toHaveLength(1);
      expect(await secrets()).toHaveLength(1);
      expect((await lane())[0]).toMatchObject({ status: "paused" });
    });

    it("refuses other ports, private servers, a missing password, an address in use and one already connected, and saves nothing", async () => {
      for (const over of [{ smtpPort: 25 }, { smtpPort: 465 }, { imapPort: 143 }]) await expect(connect(over)).rejects.toThrow(/must be (587|993)/);
      await expect(connect({ smtpHost: "127.0.0.1" })).rejects.toThrow(/server name/);
      mail.dns["inside.lane.test"] = ["10.0.0.4"];
      await expect(connect({ imapHost: "inside.lane.test" })).rejects.toThrow(/private or reserved/);
      await expect(connect({ credentials: {}, password: PASSWORD, smtpPassword: PASSWORD })).rejects.toThrow(/Enter the password/);
      expect(mail.dialled).toEqual([]);
      await new SqlStore(pg.db).insertAccount({ id: "g", companyId: CO, provider: "gmail", address: "own@cold.co", ownerUserId: "user-owner", isDefault: false });
      await expect(connect({ address: "own@cold.co" })).rejects.toThrow(/another connection/);
      expect(await secrets()).toEqual([]);
      expect(await lane()).toEqual([]);
      await connect();
      await expect(connect()).rejects.toThrow(/already connected/);
    });
  });

  describe("who may", () => {
    const refused: Array<[string, Actor]> = [
      ["a restricted member", { type: "user", userId: "user-member" }],
      ["an operator", { type: "user", userId: "user-operator" }],
      ["a suspended admin", { type: "user", userId: "user-left" }],
      ["someone outside the company", { type: "user", userId: "user-nobody" }],
      ["an agent key", { type: "agent", agentId: "agent-1" }],
      ["a run JWT", { type: "agent", agentId: "agent-1", runId: "run-1" }],
      ["a run JWT that carries an owner", { type: "agent", agentId: "agent-1", runId: "run-1", userId: "user-owner" }],
      ["an owner's session inside a run", { type: "user", userId: "user-owner", runId: "run-1" }],
      ["the system", { type: "system" }],
    ];
    it.each(refused)("refuses %s", async (_name, actor) => {
      const id = await connect();
      mail.reset();
      const before = [await secrets(), await account(id), await lane()];
      await expect(act("mailbox.lane-connections", {}, actor)).rejects.toThrow();
      await expect(act("mailbox.lane-connect", input({ address: "x@cold.co" }), actor)).rejects.toThrow();
      await expect(act("mailbox.lane-edit", { accountId: id, ...input() }, actor)).rejects.toThrow();
      await expect(act("mailbox.disconnect", { accountId: id }, actor)).rejects.toThrow();
      await sql(`UPDATE ${NAMESPACE}.accounts SET owner_user_id = $1`, [actor.userId ?? "none"]);
      await expect(act("mailbox.disconnect", { accountId: id }, actor)).rejects.toThrow();
      await expect(act("mailbox.delete-account", { accountId: id }, actor)).rejects.toThrow();
      await sql(`UPDATE ${NAMESPACE}.accounts SET owner_user_id = 'user-owner'`);
      expect(mail.dialled).toEqual([]);
      expect([await secrets(), await account(id), await lane()]).toEqual(before);
    });
  });

  describe("the password", () => {
    it("after a failed connect it is in no log line, error, activity row or table, and connecting again returns nothing of it", async () => {
      const outputs: string[] = [];
      const spies = (["stdout", "stderr"] as const).map((name) => vi.spyOn(process[name], "write").mockImplementation((chunk) => { outputs.push(String(chunk)); return true; }));
      const params = input({ credentials: { password: WRONG } });
      const error = await act("mailbox.lane-connect", params).then(() => null, (e: Error) => e);
      spies.forEach((spy) => spy.mockRestore());
      expect(error?.message).toContain("refused the username or password");
      const seen = JSON.stringify([error!.message, error!.stack, Object.values(error!), error!.cause, harness.logs, harness.activity, harness.metrics, harness.telemetry, outputs]);
      expect(seen).not.toContain(WRONG);
      expect(await secrets()).toEqual([]);
      expect(await sql(`SELECT id FROM ${NAMESPACE}.accounts`)).toEqual([]);

      const result = await act("mailbox.lane-connect", input());
      const pages = [result, await act("mailbox.lane-connections"), await act("mailbox.load"), await act("mailbox.cold-lane"), harness.activity, harness.logs];
      const sealed = (await secrets())[0]!.secret_sealed!;
      for (const text of pages.map((page) => JSON.stringify(page))) {
        expect(text).not.toContain(PASSWORD);
        expect(text).not.toContain(sealed);
      }
    });

    it("the host's log redactor covers the parameters the page sends, and would not cover `smtpPassword`", async () => {
      // The host's own file, by a computed path: it lies outside this package's type check.
      const path = new URL("../../../../server/src/middleware/redact-sensitive.ts", import.meta.url).pathname;
      const { redactSensitive } = (await import(/* @vite-ignore */ path)) as { redactSensitive(value: unknown): unknown };
      expect(JSON.stringify(redactSensitive({ params: { smtpPassword: PASSWORD } }))).toContain(PASSWORD);
      expect(JSON.stringify(redactSensitive({ params: input() }))).not.toContain(PASSWORD);
    });

    it("a row copied to another account does not open, nor one beside another server, username, company or key purpose", async () => {
      await connect();
      const second = await connect({ address: "two@cold.co", username: "two@cold.co" });
      const [one] = (await secrets()).filter((row) => row.account_id !== second);
      const ring = await keyring();
      await sql(`UPDATE ${NAMESPACE}.lane_credentials SET secret_sealed = $1, username = $2 WHERE account_id = $3`, [one!.secret_sealed, one!.username, second]);
      const copied = (await secrets()).find((row) => row.account_id === second)!;
      expect(() => openLanePassword(copied, ring)).toThrow(/another mailbox or server/);
      for (const over of [{ smtp_host: "evil.test" }, { imap_host: "evil.test" }, { username: "x" }]) expect(() => openLanePassword({ ...one!, ...over }, ring)).toThrow(/another mailbox or server/);
      const { buildKeyring } = await import("@partnersinbiz/pib-plugin-kit");
      expect(() => openLanePassword(one!, buildKeyring({ purpose: "mailbox-gmail", companyId: CO, secret: "x".repeat(20) }))).toThrow();
      expect(() => openLanePassword(one!, buildKeyring({ purpose: "mailbox-lane", companyId: "co-2", secret: "x".repeat(20) }))).toThrow();
    });
  });

  describe("edit", () => {
    it("needs the password again for a new server or username, and keeps the old connection when the new one fails", async () => {
      const id = await connect();
      const before = await secrets();
      mail.dns["new.lane.test"] = [PUBLIC_IP];
      for (const over of [{ smtpHost: "new.lane.test" }, { imapHost: "new.lane.test" }, { username: "other" }, { smtpPort: 587, imapPort: 993 }]) {
        await expect(act("mailbox.lane-edit", { accountId: id, ...input(over), credentials: {} })).rejects.toThrow(/needs it again/);
      }
      await expect(act("mailbox.lane-edit", { accountId: id, ...input({ smtpPort: 2525 }) })).rejects.toThrow(/must be 587/);
      await expect(act("mailbox.lane-edit", { accountId: id, ...input({ credentials: { password: WRONG } }) })).rejects.toThrow(/refused the username/);
      expect(await secrets()).toEqual(before);
    });

    it("saves the new details, clears a login stop, and does not resume the mailbox", async () => {
      const id = await connect();
      await sql(`UPDATE ${NAMESPACE}.lane_credentials SET login_stopped_at = now(), login_stop_reason = 'bad password'`);
      mail.password = "New-pass-2";
      await act("mailbox.lane-edit", { accountId: id, ...input({ username: "other", credentials: { password: "New-pass-2" } }) }, ADMIN);
      const [row] = await secrets();
      expect(row).toMatchObject({ username: "other", login_stopped_at: null, login_stop_reason: null });
      expect(openLanePassword(row!, await keyring())).toBe("New-pass-2");
      expect((await lane())[0]!.status).toBe("paused");
    });

    it("does not bring back a mailbox that was disconnected during the sign-in", async () => {
      const id = await connect();
      servers.during = () => act("mailbox.disconnect", { accountId: id });
      await expect(act("mailbox.lane-edit", { accountId: id, ...input() })).rejects.toThrow(/changed by someone else/);
      expect((await secrets())[0]!.secret_sealed).toBeNull();
      expect((await account(id))!.status).toBe("disconnected");
    });
  });

  describe("disconnect and delete", () => {
    it("disconnect removes the password and pauses an active mailbox; connecting again keeps it paused", async () => {
      const id = await connect();
      const [box] = await sql<{ id: string }>(`SELECT id FROM ${NAMESPACE}.cold_mailboxes`);
      await act("mailbox.cold-lane-resume", { id: box!.id });
      await act("mailbox.disconnect", { accountId: id });
      expect((await secrets())[0]).toMatchObject({ secret_sealed: null, smtp_host: SMTP_HOST });
      expect(await account(id)).toMatchObject({ status: "disconnected" });
      expect((await lane())[0]!.status).toBe("paused");
      expect(await connect()).toBe(id);
      expect(await account(id)).toMatchObject({ status: "connected" });
      expect((await lane())[0]!.status).toBe("paused");
    });

    it("delete is only for a disconnected mailbox, and removes the password row even when a later step fails", async () => {
      const id = await connect();
      await expect(act("mailbox.delete-account", { accountId: id })).rejects.toThrow(/Disconnect/);
      const store = new SqlStore({ ...pg.db, execute: async (text: string, params?: unknown[]) => { if (text.includes(".decisions")) throw new Error("db away"); return pg.db.execute(text, params); } } as never);
      await expect(store.deleteAccount(CO, id)).rejects.toThrow("db away");
      expect(await secrets()).toEqual([]);
      await act("mailbox.disconnect", { accountId: id });
      await act("mailbox.delete-account", { accountId: id });
      expect(await account(id)).toBeUndefined();
      expect(await lane()).toEqual([{ address: LANE, status: "paused", account_id: null }]);
    });

    it("deleteAccount removes the password of that account only", async () => {
      const id = await connect();
      const other = await connect({ address: "two@cold.co" });
      await new SqlStore(pg.db).deleteAccount(CO, id);
      expect((await secrets()).map((row) => row.account_id)).toEqual([other]);
    });
  });

  it("the account stays a lane mailbox when its address leaves the lane, and is never an ordinary sender", async () => {
    const id = await connect();
    const [box] = await sql<{ id: string }>(`SELECT id FROM ${NAMESPACE}.cold_mailboxes`);
    await act("mailbox.cold-lane-remove", { id: box!.id });
    expect(await new SqlStore(pg.db).getAccount(CO, id)).toMatchObject({ cold_lane: true });
    await expect(act("mailbox.set-default", { accountId: id })).rejects.toThrow(/cold/i);
    await expect(act("mailbox.sync-now", { accountId: id })).rejects.toThrow(/No connected Gmail account/);
    expect(await new SqlStore(pg.db).listSyncAccounts()).toEqual([]);
  });
});
