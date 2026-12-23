/**
 * The SMTP/IMAP connection of a cold lane mailbox (PAR-22544): a company owner or admin connects, edits and disconnects it. The
 * password is sealed with its own key purpose and never leaves the worker again. Nothing here sends mail, and a connected mailbox
 * starts paused.
 */
import { createHash } from "node:crypto";
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { buildKeyring, LOCAL_BOARD_USER_ID, openJson, sealJson, TokenKeyError, type TokenKeyring } from "@partnersinbiz/pib-plugin-kit";
import { assertMayJoinLane, laneAddress, pauseForConnection } from "./cold-lane-manage.js";
import type { ColdDb } from "./cold-lane.js";
import { loadMailboxConfig, type LoadedConfig } from "./config.js";
import { MailboxError } from "./domain.js";
import type { Env } from "./gmail/env.js";
import { disconnect, removeAccount } from "./gmail/oauth.js";
import type { AccountRow } from "./gmail/types.js";
import { checkLaneSignIn, LANE_IMAP_PORT, LANE_SMTP_PORT, laneHost, type LaneServer } from "./lane-net.js";
import { isLaneProvider, LANE_PROVIDER } from "./lane-provider.js";
import { NAMESPACE } from "./namespace.js";

const ACCOUNTS = `${NAMESPACE}.accounts`;
const CREDENTIALS = `${NAMESPACE}.lane_credentials`;
const db = (env: Env): ColdDb => env.ctx.db as unknown as ColdDb;

export const LANE_ADMIN_ONLY = "Only a company owner or admin, signed in to Paperclip, can manage a lane mailbox's connection. Agents cannot.";

/** The signed-in owner or admin behind this call. Refuses agents (agent key or run token), a session used inside a run, and everyone else. */
export async function requireLaneAdmin(ctx: Pick<PluginContext, "access">, context: PluginPerformActionContext): Promise<string> {
  const actor = context.actor;
  const userId = actor?.type === "user" && typeof actor.userId === "string" ? actor.userId.trim() : "";
  if (!context.companyId || !userId || actor.agentId || actor.runId) throw new MailboxError(LANE_ADMIN_ONLY);
  if (userId === LOCAL_BOARD_USER_ID) return userId;
  let role: string | null | undefined;
  try {
    const members = await ctx.access.members.list({ companyId: context.companyId });
    role = members.find((m) => m.principalType === "user" && m.principalId === userId && m.status === "active")?.membershipRole;
  } catch {
    throw new MailboxError("Cannot verify your role in this company");
  }
  if (role !== "owner" && role !== "admin") throw new MailboxError(LANE_ADMIN_ONLY);
  return userId;
}

// ── the sealed password ──

interface LaneSecret {
  accountId: string;
  smtpHost: string;
  imapHost: string;
  username: string;
  password: string;
}

export interface LaneCredentialRow {
  account_id: string;
  smtp_host: string;
  imap_host: string;
  username: string;
  secret_sealed: string | null;
}

export async function laneKeyring(loaded: LoadedConfig): Promise<TokenKeyring> {
  const secret = await loaded.secrets.get("encryptionKey");
  if (!secret) throw new MailboxError("The token encryption key is not set. Add it in the Mailbox settings before connecting a lane mailbox.");
  return buildKeyring({ purpose: "mailbox-lane", companyId: loaded.companyId, secret });
}

const sealSecret = (accountId: string, server: LaneServer, keyring: TokenKeyring): string =>
  sealJson({ accountId, smtpHost: server.smtpHost, imapHost: server.imapHost, username: server.username, password: server.password } satisfies LaneSecret, keyring);

/** The password of one mailbox. A secret copied from another account, or beside a changed server or username, does not open. */
export function openLanePassword(row: LaneCredentialRow, keyring: TokenKeyring): string {
  if (!row.secret_sealed) throw new MailboxError("This lane mailbox is disconnected");
  const secret = openJson<LaneSecret>(row.secret_sealed, keyring);
  if (secret.accountId !== row.account_id || secret.smtpHost !== row.smtp_host || secret.imapHost !== row.imap_host || secret.username !== row.username) {
    throw new TokenKeyError("The stored password belongs to another mailbox or server. Enter the password again.");
  }
  return secret.password;
}

// ── connect, edit, disconnect ──

function onlyPort(value: unknown, port: number, label: string): void {
  if (value !== undefined && value !== null && value !== "" && Number(value) !== port) throw new MailboxError(`${label} must be ${port}`);
}

/** The password travels under `credentials`, which the host removes from its logs. */
function serverInput(params: Record<string, unknown>): LaneServer {
  onlyPort(params.smtpPort, LANE_SMTP_PORT, "The SMTP port");
  onlyPort(params.imapPort, LANE_IMAP_PORT, "The IMAP port");
  const smtpHost = laneHost(params.smtpHost, "The SMTP server");
  const imapHost = laneHost(params.imapHost, "The IMAP server");
  const username = typeof params.username === "string" ? params.username.trim() : "";
  if (!username || username.length > 320 || /[\u0000-\u001f\u007f]/.test(username)) throw new MailboxError("Enter the username");
  const password = (params.credentials as { password?: unknown } | null | undefined)?.password;
  if (typeof password !== "string" || !password) throw new MailboxError("Enter the password. Changing the server or username needs it again.");
  if (password.length > 1000 || /[\u0000\r\n]/.test(password)) throw new MailboxError("The password contains characters a mail server does not take");
  return { smtpHost, imapHost, username, password };
}

async function credentials(env: Env, companyId: string, accountId: string): Promise<LaneCredentialRow | null> {
  const rows = await db(env).query<LaneCredentialRow>(
    `SELECT account_id, smtp_host, imap_host, username, secret_sealed FROM ${CREDENTIALS} WHERE company_id = $1 AND account_id = $2`,
    [companyId, accountId],
  );
  return rows[0] ?? null;
}

async function log(env: Env, companyId: string, accountId: string, action: string, address: string, by: string): Promise<void> {
  const done = { connect: "connected, paused", edit: "connection changed", disconnect: "disconnected", delete: "deleted" }[action];
  await env.ctx.activity.log({ companyId, message: `Lane mailbox ${address} ${done}`, entityType: "mailbox_account", entityId: accountId, metadata: { action: `lane_${action}`, address, by } });
}

const CHANGED = "This mailbox was changed by someone else in the meantime. Nothing was saved. Reload and try again.";

function laneAccountId(companyId: string, address: string): string {
  const hex = createHash("sha256").update(`lane-account\n${companyId}\n${address}`).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

/** Connects a new lane mailbox, or one that was disconnected. It is always paused afterwards. */
export async function connectLaneMailbox(env: Env, companyId: string, userId: string, params: Record<string, unknown>) {
  const address = laneAddress(params.address);
  const server = serverInput(params);
  const same = (await env.store.listAccounts(companyId)).filter((row) => row.address.trim().toLowerCase() === address);
  if (same.some((row) => !isLaneProvider(row.provider))) throw new MailboxError(`${address} is already in the Mailbox with another connection. Delete that one first.`);
  let account: AccountRow | null = same[0] ?? null;
  if (account) {
    assertMayJoinLane(account);
    if ((await credentials(env, companyId, account.id))?.secret_sealed) throw new MailboxError(`${address} is already connected. Edit its connection instead.`);
  }
  // Before the sign-in, so a missing key is not found out after it.
  const keyring = await laneKeyring(await loadMailboxConfig(env.ctx, companyId));
  await checkLaneSignIn(server, env.lane);

  // The lane row comes first and is paused: from its first moment the account is a lane mailbox that sends nothing.
  await pauseForConnection(env, companyId, userId, address, "Newly connected. Resume it when it is ready.");
  if (!account) {
    // The id follows from the address, so of two people connecting the same one at once only one gets the account.
    const id = laneAccountId(companyId, address);
    if (await env.store.getAccount(companyId, id)) throw new MailboxError(CHANGED);
    try {
      await env.store.insertAccount({ id, companyId, provider: LANE_PROVIDER, address, ownerUserId: userId, isDefault: false, visibility: "private", sharedWithUserIds: [], autoTasksMode: "off" });
    } catch (error) {
      if (await env.store.getAccount(companyId, id)) throw new MailboxError(CHANGED);
      throw error;
    }
    account = await env.store.getAccount(companyId, id);
    if (!account) throw new MailboxError(CHANGED);
  }
  await env.store.linkColdMailbox(companyId, account.id);
  const sealed = sealSecret(account.id, server, keyring);
  const saved = await db(env).execute(
    `INSERT INTO ${CREDENTIALS} AS c (company_id, account_id, smtp_host, smtp_port, imap_host, imap_port, username, secret_sealed)
     VALUES ($1, $2, $3, ${LANE_SMTP_PORT}, $4, ${LANE_IMAP_PORT}, $5, $6)
     ON CONFLICT (account_id) DO UPDATE SET smtp_host = EXCLUDED.smtp_host, imap_host = EXCLUDED.imap_host, username = EXCLUDED.username, secret_sealed = EXCLUDED.secret_sealed,
       login_stopped_at = NULL, login_stop_reason = NULL, updated_at = now()
     WHERE c.company_id = EXCLUDED.company_id AND c.secret_sealed IS NULL`,
    [companyId, account.id, server.smtpHost, server.imapHost, server.username, sealed],
  );
  if (saved.rowCount === 0) throw new MailboxError(CHANGED);
  // Only while our own secret is still there: a disconnect that came in between wins.
  const marked = await db(env).execute(
    `UPDATE ${ACCOUNTS} AS a SET status = 'connected', last_error = NULL, connected_by_user_id = $3, connected_at = now(), updated_at = now()
      WHERE a.company_id = $1 AND a.id = $2 AND EXISTS (SELECT 1 FROM ${CREDENTIALS} c WHERE c.account_id = a.id AND c.secret_sealed = $4)`,
    [companyId, account.id, userId, sealed],
  );
  if (marked.rowCount === 0) throw new MailboxError(CHANGED);
  await log(env, companyId, account.id, "connect", address, userId);
  return { accountId: account.id, address, status: "connected" };
}

async function laneAccount(env: Env, companyId: string, accountId: string): Promise<AccountRow> {
  const account = await env.store.getAccount(companyId, accountId);
  if (!account || !isLaneProvider(account.provider)) throw new MailboxError("Lane mailbox not found");
  return account;
}

/** New server, username or password of a connected mailbox. The password is always asked again, and the old connection stays until the new one signed in. */
export async function editLaneMailbox(env: Env, companyId: string, userId: string, accountId: string, params: Record<string, unknown>) {
  const account = await laneAccount(env, companyId, accountId);
  const before = await credentials(env, companyId, accountId);
  if (!before?.secret_sealed) throw new MailboxError("This lane mailbox is disconnected. Connect it again.");
  const server = serverInput(params);
  const keyring = await laneKeyring(await loadMailboxConfig(env.ctx, companyId));
  await checkLaneSignIn(server, env.lane);
  // Compared with the secret we started from, so an edit never brings back a mailbox that was disconnected during the sign-in.
  const saved = await db(env).execute(
    `UPDATE ${CREDENTIALS} SET smtp_host = $3, imap_host = $4, username = $5, secret_sealed = $6, login_stopped_at = NULL, login_stop_reason = NULL, updated_at = now()
      WHERE company_id = $1 AND account_id = $2 AND secret_sealed = $7`,
    [companyId, accountId, server.smtpHost, server.imapHost, server.username, sealSecret(accountId, server, keyring), before.secret_sealed],
  );
  if (saved.rowCount === 0) throw new MailboxError(CHANGED);
  await log(env, companyId, accountId, "edit", account.address, userId);
  return { accountId, address: account.address, status: account.status };
}

/** Removes the password and pauses the mailbox. The server and username stay, to connect it again. */
export async function disconnectLaneMailbox(env: Env, companyId: string, userId: string, accountId: string) {
  const account = await laneAccount(env, companyId, accountId);
  const result = await disconnect(env, companyId, accountId);
  await pauseForConnection(env, companyId, userId, account.address.trim().toLowerCase(), "Disconnected", { existingOnly: true });
  await log(env, companyId, accountId, "disconnect", account.address, userId);
  return result;
}

/** Deletes a disconnected lane mailbox with its mail. Its lane row stays, paused, with the sending history. */
export async function deleteLaneMailbox(env: Env, companyId: string, userId: string, accountId: string) {
  const account = await laneAccount(env, companyId, accountId);
  const result = await removeAccount(env, companyId, accountId);
  await pauseForConnection(env, companyId, userId, account.address.trim().toLowerCase(), "Its connection was deleted", { existingOnly: true });
  await log(env, companyId, accountId, "delete", account.address, userId);
  return result;
}

/** What the page shows about each connection. Never the password, not even sealed. */
export async function laneConnections(env: Env, companyId: string) {
  const rows = await db(env).query<{ account_id: string; address: string; status: string; smtp_host: string | null; imap_host: string | null; username: string | null; connected: boolean; login_stop_reason: string | null }>(
    `SELECT a.id AS account_id, a.address, a.status, c.smtp_host, c.imap_host, c.username, (c.secret_sealed IS NOT NULL) AS connected, c.login_stop_reason
       FROM ${ACCOUNTS} a LEFT JOIN ${CREDENTIALS} c ON c.company_id = a.company_id AND c.account_id = a.id
      WHERE a.company_id = $1 AND a.provider = '${LANE_PROVIDER}' ORDER BY a.address`,
    [companyId],
  );
  return {
    connections: rows.map((row) => ({
      accountId: row.account_id, address: row.address, connected: row.connected && row.status === "connected",
      smtpHost: row.smtp_host ?? "", imapHost: row.imap_host ?? "", username: row.username ?? row.address, loginStopReason: row.login_stop_reason,
    })),
  };
}
