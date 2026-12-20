// JSON-line logger. Tokens never reach the log: callers log paths without query strings,
// and every line is scrubbed for the token parameter and token-shaped values as a backstop.

import { TOKEN_PARAM } from "./token.mjs";

const PARAM_RE = new RegExp(`${TOKEN_PARAM}=[^&\\s"]*`, "g");
const TOKEN_RE = /v1\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g;

export function redact(text) {
  return String(text).replace(PARAM_RE, `${TOKEN_PARAM}=[redacted]`).replace(TOKEN_RE, "[redacted]");
}

export function createLogger(write = (line) => process.stdout.write(line)) {
  return (event) => {
    write(redact(JSON.stringify({ ts: new Date().toISOString(), ...event })) + "\n");
  };
}
