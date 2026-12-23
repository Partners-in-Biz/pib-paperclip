/** Reaching a lane mail server (PAR-22544): which addresses are refused, that the checked address is the one dialled, and that TLS checks the name. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkedAddress, checkLaneSignIn, isPublicAddress, laneHost } from "../src/lane-net.js";
import { IMAP_HOST, PUBLIC_IP, SMTP_HOST, startFakeMail, type FakeMail } from "./helpers/fake-mail-server.js";

let mail: FakeMail;
beforeAll(async () => { mail = await startFakeMail(); });
beforeEach(() => mail.reset());
afterAll(async () => { await mail?.stop(); });

const server = (over: Record<string, string> = {}) => ({ smtpHost: SMTP_HOST, imapHost: IMAP_HOST, username: "a@lane.co", password: "Right-pass-1", ...over });
const failure = async (over: Record<string, string> = {}) => checkLaneSignIn(server(over), mail.net).then(() => "", (error: Error) => `${error.message}\n${error.stack}\n${JSON.stringify(error)}`);

describe("addresses", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.1",
    "::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "2001::1", "not-an-ip"])("refuses %s", (ip) => expect(isPublicAddress(ip)).toBe(false));
  it.each(["8.8.8.8", PUBLIC_IP, "172.32.0.1", "2606:4700:4700::1111", "2a00:1450:4009::5"])("takes %s", (ip) => expect(isPublicAddress(ip)).toBe(true));

  it("refuses a host with any private address, and one that is not found", async () => {
    mail.dns[SMTP_HOST] = [PUBLIC_IP, "10.0.0.5"];
    await expect(checkedAddress(SMTP_HOST, mail.net)).rejects.toThrow(/private or reserved/);
    await expect(checkedAddress("gone.lane.test", mail.net)).rejects.toThrow(/not found/);
  });

  it.each(["127.0.0.1", "[::1]", "localhost", "2130706433", "0x7f.1", "a b.co", "smtp.co/x", "u@smtp.co", "smtp.co:25", "", null])("refuses %s as a server name", (host) => expect(() => laneHost(host, "The SMTP server")).toThrow(/server name/));
  it("cleans a server name", () => expect(laneHost(" SMTP.Example.com. ", "x")).toBe("smtp.example.com"));
});

describe("signing in", () => {
  it("dials the checked address on 587 and 993 once, checks the name in the certificate, and hands over no email", async () => {
    await checkLaneSignIn(server(), mail.net);
    expect(mail.dialled).toEqual([{ address: PUBLIC_IP, port: 587 }, { address: PUBLIC_IP, port: 993 }]);
    expect(mail.serverNames).toEqual([SMTP_HOST, IMAP_HOST]);
    expect(mail.logins).toEqual(["smtp:a@lane.co", "imap:a@lane.co"]);
    expect(mail.mailCommands).toEqual([]);
  });

  it.each([["smtpHost", "SMTP"], ["imapHost", "IMAP"]])("refuses a certificate for another name (%s) and gives it no password", async (field, kind) => {
    mail.dns["other.lane.test"] = [PUBLIC_IP];
    expect(await failure({ [field]: "other.lane.test" })).toContain(`(${kind})`);
    expect(mail.logins).toEqual(kind === "SMTP" ? [] : ["smtp:a@lane.co"]);
  });

  it("never sends the password without TLS", async () => {
    mail.noStartTls = true;
    expect(await failure()).toContain("safe connection");
    expect(mail.logins).toEqual([]);
    expect(mail.plainLines.some((line) => line.startsWith("AUTH"))).toBe(false);
  });

  it("connects to nothing when either server is private", async () => {
    mail.dns[IMAP_HOST] = ["192.168.0.9"];
    expect(await failure()).toContain("private or reserved");
    expect(mail.dialled).toEqual([]);
  });

  it("tries a wrong password once, and the answer of the server that repeats it stays out of the error", async () => {
    const text = await failure({ password: "Wrong-pass-9" });
    expect(text).toContain("refused the username or password (SMTP)");
    expect(text).not.toContain("Wrong-pass-9");
    expect(mail.logins).toEqual(["smtp:a@lane.co"]);
  });
});
