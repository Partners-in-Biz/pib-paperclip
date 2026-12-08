/**
 * The words of a failure, whatever threw it (PAR-15051 M1). The host bridge rejects a plugin action with a plain
 * `{ code, message }` object, not an `Error` (`ui/src/plugins/bridge.ts`, `extractBridgeError`), so an
 * `instanceof Error` check read every bridge failure as "unknown error".
 */
import { clip } from "./agent-chat.js";

/**
 * `<code>: <message>` from an `Error` or any object with a string `message` (the message alone with `withCode`
 * false); null when there is no message.
 */
export function errorMessage(err: unknown, withCode = true): string | null {
  if (typeof err === "string") return err.trim() || null;
  if (!err || typeof err !== "object") return null;
  const { message, code } = err as { message?: unknown; code?: unknown };
  if (typeof message !== "string" || !message.trim()) return null;
  const text = message.trim();
  const tag = typeof code === "string" ? code.trim() : "";
  return withCode && tag && !text.startsWith(tag) ? `${tag}: ${text}` : text;
}

/** `errorMessage` clipped to `max` characters, or `fallback` when the failure carries no message. */
export function errorText(err: unknown, fallback = "unknown error", max = 160): string {
  const text = errorMessage(err);
  return text ? clip(text, max) : fallback;
}
