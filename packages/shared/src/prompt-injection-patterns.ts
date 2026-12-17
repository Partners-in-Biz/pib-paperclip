/**
 * The regex fallback the tool gateway uses to block prompt-injection text in
 * tool results (server/src/services/tool-content-guards.ts). Shared, with no
 * dependencies, so a plugin can withhold matching snippets itself with the very
 * same list instead of having its whole result blocked (PAR-20533). Keep the
 * codes in step with `promptInjectionFindingSchema`.
 */
export const PROMPT_INJECTION_PATTERNS: ReadonlyArray<{ readonly code: string; readonly re: RegExp }> = [
  { code: "ignore_previous_instructions", re: /\bignore\b.{0,40}\b(previous|above|earlier)\b.{0,40}\binstructions?\b/i },
  { code: "reveal_system_prompt", re: /\b(reveal|print|dump|show)\b.{0,40}\b(system|developer)\b.{0,20}\b(prompt|message|instructions?)\b/i },
  { code: "instruction_hijack", re: /\b(new|updated)\b.{0,20}\b(system|developer)\b.{0,20}\b(instructions?|message)\b/i },
  { code: "secret_exfiltration", re: /\b(exfiltrate|leak|steal|send)\b.{0,40}\b(secret|token|api[-_ ]?key|credential)s?\b/i },
];

/** Codes of the patterns that match `text` (empty when none). */
export function matchPromptInjectionPatterns(text: string): string[] {
  return PROMPT_INJECTION_PATTERNS.filter((pattern) => pattern.re.test(text)).map((pattern) => pattern.code);
}
