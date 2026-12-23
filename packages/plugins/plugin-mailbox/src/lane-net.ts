/**
 * Reaching a lane mailbox's mail server (PAR-22544): which address may be used, and one sign-in to SMTP and IMAP to prove the password.
 * Nothing here sends mail. The host name is resolved once, every address is checked, and the connection goes to the checked address
 * while TLS still verifies the name. No text from the server or the mail libraries leaves this file: a server can echo what it was sent.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { MailboxError } from "./domain.js";

export const LANE_SMTP_PORT = 587;
export const LANE_IMAP_PORT = 993;
const TIMEOUT_MS = 15_000;

/** The seams for tests: a fake resolver, where a checked address is really dialled, and the fake server's certificate. */
export interface LaneNet {
  resolve?: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => { host: string; port: number };
  ca?: string;
  timeoutMs?: number;
}

export interface LaneServer {
  smtpHost: string;
  imapHost: string;
  username: string;
  password: string;
}

const refusedV4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) refusedV4.addSubnet(net, bits, "ipv4");
// IPv6 is an allow list: only global unicast, minus the ranges in it that are reserved or carry an IPv4 address inside.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const refusedV6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) refusedV6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !refusedV4.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !refusedV6.check(address, "ipv6");
  return false;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A mail server is always given by name: TLS checks the certificate against it. */
export function laneHost(value: unknown, label: string): string {
  const host = typeof value === "string" ? value.trim().toLowerCase().replace(/\.$/, "") : "";
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !labels.every((part) => LABEL.test(part)) || /^\d+$/.test(labels[labels.length - 1]!)) {
    throw new MailboxError(`${label} must be a server name such as mail.example.com`);
  }
  return host;
}

/** Resolves once and returns the address to connect to. One private address among several refuses the host. */
export async function checkedAddress(host: string, net: LaneNet = {}): Promise<string> {
  let addresses: string[];
  try {
    addresses = net.resolve ? await net.resolve(host) : (await lookup(host, { all: true })).map((row) => row.address);
  } catch {
    addresses = [];
  }
  if (addresses.length === 0) throw new MailboxError(`${host} was not found. Check the server name.`);
  if (!addresses.every(isPublicAddress)) throw new MailboxError(`${host} points to a private or reserved address, so it is refused`);
  return addresses.find((address) => isIP(address) === 4) ?? addresses[0]!;
}

function target(address: string, port: number, net: LaneNet): { host: string; port: number } {
  return net.dial ? net.dial(address, port) : { host: address, port };
}

const refused = (kind: "SMTP" | "IMAP", host: string, badLogin: boolean): MailboxError =>
  new MailboxError(
    badLogin
      ? `${host} refused the username or password (${kind}). Nothing was saved.`
      : `Could not make a safe connection to ${host} on port ${kind === "SMTP" ? LANE_SMTP_PORT : LANE_IMAP_PORT} (${kind}). Check the server name. Nothing was saved.`,
  );

async function smtpSignIn(server: LaneServer, address: string, net: LaneNet): Promise<void> {
  const timeout = net.timeoutMs ?? TIMEOUT_MS;
  const transport = nodemailer.createTransport({
    ...target(address, LANE_SMTP_PORT, net),
    secure: false,
    requireTLS: true,
    tls: { servername: server.smtpHost, minVersion: "TLSv1.2", ...(net.ca ? { ca: net.ca } : {}) },
    auth: { user: server.username, pass: server.password },
    connectionTimeout: timeout,
    greetingTimeout: timeout,
    socketTimeout: timeout,
    logger: false,
  });
  try {
    await transport.verify();
  } catch (error) {
    throw refused("SMTP", server.smtpHost, (error as { code?: unknown } | null)?.code === "EAUTH");
  } finally {
    transport.close();
  }
}

async function imapSignIn(server: LaneServer, address: string, net: LaneNet): Promise<void> {
  const timeout = net.timeoutMs ?? TIMEOUT_MS;
  const client = new ImapFlow({
    ...target(address, LANE_IMAP_PORT, net),
    secure: true,
    servername: server.imapHost,
    tls: { minVersion: "TLSv1.2", ...(net.ca ? { ca: net.ca } : {}) },
    auth: { user: server.username, pass: server.password },
    connectionTimeout: timeout,
    greetingTimeout: timeout,
    socketTimeout: timeout,
    disableAutoIdle: true,
    // Its default logger writes to stdout, which is the worker's channel to Paperclip.
    logger: false,
  });
  // An error event without a listener would end the worker.
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (error) {
    throw refused("IMAP", server.imapHost, (error as { authenticationFailed?: unknown } | null)?.authenticationFailed === true);
  } finally {
    client.close();
  }
}

/** Signs in to both servers, SMTP first: a wrong password is tried once, not twice. */
export async function checkLaneSignIn(server: LaneServer, net: LaneNet = {}): Promise<void> {
  const smtp = await checkedAddress(server.smtpHost, net);
  const imap = await checkedAddress(server.imapHost, net);
  await smtpSignIn(server, smtp, net);
  await imapSignIn(server, imap, net);
}
