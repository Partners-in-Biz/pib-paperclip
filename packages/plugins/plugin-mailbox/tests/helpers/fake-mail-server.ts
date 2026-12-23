/**
 * A fake SMTP (STARTTLS) and IMAP (TLS) server on 127.0.0.1 for the lane connection (PAR-22544). They only know a sign-in; any attempt to
 * hand over an email is recorded in `mailCommands`. The certificate is made when the test runs, so no key is kept in the repository.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net, { type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import type { LaneNet } from "../../src/lane-net.js";

export const SMTP_HOST = "smtp.lane.test";
export const IMAP_HOST = "imap.lane.test";
export const PUBLIC_IP = "93.184.215.14";

function certificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "lane-cert-"));
  try {
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=lane.test", "-addext", `subjectAltName=DNS:${SMTP_HOST},DNS:${IMAP_HOST}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface FakeMail {
  password: string;
  /** Offer no STARTTLS, as a server (or someone in between) that wants the password in the clear. */
  noStartTls: boolean;
  logins: string[];
  mailCommands: string[];
  serverNames: string[];
  plainLines: string[];
  dialled: Array<{ address: string; port: number }>;
  dns: Record<string, string[]>;
  net: LaneNet;
  reset(): void;
  stop(): Promise<void>;
}

export async function startFakeMail(): Promise<FakeMail> {
  const { key, cert } = certificate();
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  };
  const lines = (socket: Socket, on: (line: string) => void) => {
    let rest = "";
    socket.on("data", (chunk) => {
      const parts = (rest + chunk.toString("utf8")).split("\r\n");
      rest = parts.pop()!;
      parts.forEach(on);
    });
  };

  const smtpSession = (socket: Socket, secure: boolean) => {
    const say = (text: string) => socket.write(`${text}\r\n`);
    lines(socket, (line) => {
      if (!secure) fake.plainLines.push(line);
      const verb = line.split(" ")[0]!.toUpperCase();
      if (verb === "EHLO") say(secure ? "250-hi\r\n250 AUTH PLAIN" : fake.noStartTls ? "250-hi\r\n250 AUTH PLAIN" : "250-hi\r\n250 STARTTLS");
      else if (verb === "STARTTLS" && fake.noStartTls) say("502 not here");
      else if (verb === "STARTTLS" && !secure) {
        socket.write("220 go\r\n", () => {
          socket.removeAllListeners("data");
          const upgraded = new tls.TLSSocket(socket, { isServer: true, key, cert, SNICallback: (name, done) => { fake.serverNames.push(name); done(null); } });
          track(upgraded);
          smtpSession(upgraded, true);
        });
      } else if (verb === "AUTH") {
        const [, user, password] = Buffer.from(line.split(" ")[2] ?? "", "base64").toString("utf8").split("\0");
        fake.logins.push(`smtp:${user}`);
        // A careless server repeats the password in its answer.
        say(password === fake.password ? "235 ok" : `535 5.7.8 bad password ${password}`);
      } else if (verb === "QUIT") socket.end("221 bye\r\n");
      else {
        if (["MAIL", "RCPT", "DATA"].includes(verb)) fake.mailCommands.push(line);
        say("250 ok");
      }
    });
  };

  const smtp = net.createServer((socket) => {
    track(socket);
    socket.write("220 fake\r\n");
    smtpSession(socket, false);
  });
  const imap = tls.createServer({ key, cert, SNICallback: (name, done) => { fake.serverNames.push(name); done(null); } }, (socket) => {
    track(socket);
    socket.write("* OK [CAPABILITY IMAP4rev1] fake\r\n");
    lines(socket, (line) => {
      const [tag, verb = "", ...rest] = line.split(" ");
      if (verb.toUpperCase() === "LOGIN") {
        const [user, password] = rest.map((part) => part.replace(/^"|"$/g, ""));
        fake.logins.push(`imap:${user}`);
        socket.write(password === fake.password ? `${tag} OK [CAPABILITY IMAP4rev1] in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] bad password ${password}\r\n`);
      } else if (verb.toUpperCase() === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
      else socket.write(`${tag} OK done\r\n`);
    });
  });
  imap.on("tlsClientError", () => undefined);
  const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  const [smtpPort, imapPort] = [await listen(smtp), await listen(imap)];

  const fake: FakeMail = {
    password: "", noStartTls: false, logins: [], mailCommands: [], serverNames: [], plainLines: [], dialled: [], dns: {},
    net: {
      ca: cert,
      timeoutMs: 3000,
      resolve: async (host) => fake.dns[host] ?? [],
      dial: (address, port) => {
        fake.dialled.push({ address, port });
        return { host: "127.0.0.1", port: port === 587 ? smtpPort : imapPort };
      },
    },
    reset() {
      Object.assign(fake, { password: "Right-pass-1", noStartTls: false, logins: [], mailCommands: [], serverNames: [], plainLines: [], dialled: [], dns: { [SMTP_HOST]: [PUBLIC_IP], [IMAP_HOST]: [PUBLIC_IP] } });
    },
    async stop() {
      for (const socket of sockets) socket.destroy();
      await Promise.all([smtp, imap].map((server) => new Promise((resolve) => server.close(resolve))));
    },
  };
  fake.reset();
  return fake;
}
