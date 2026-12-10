/**
 * PAR-16697 stage 5 (PAR-17089): one reader of who a call works for. Core keeps sending the run's person in
 * `onBehalfOfUserId` for older kits, also for a run it classed as system work (`agent_service`) or could not class
 * (`none`). A plugin that read that field directly treated such a run as that person. The kit reader answers "nobody"
 * for both, and for a run with several people on its tasks; no plugin reads the field itself any more.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { actingPersonOf, callerPersonId, hostActingPerson, soleActingPersonId } from "../src/access/acting-person.js";
import { PLUGIN_KIT_ROOT } from "./helpers/pg.js";

const OWNER = "user-owner";
const MEMBER = "user-member";

/** What core sends (stage 1c): today's person and mark, the class and everyone behind the call. */
const sent = (kind: string | undefined, people: string[] | undefined, userId: string | null, restricted = false) => ({
  onBehalfOfUserId: userId,
  onBehalfOfRestricted: restricted,
  ...(kind === undefined ? {} : { onBehalfOfKind: kind as "person", onBehalfOfOrigin: kind === "agent_service" ? "routine_schedule" : null }),
  ...(people === undefined ? {} : { onBehalfOfPeople: people }),
});

describe("soleActingPersonId and actingPersonOf: the host context", () => {
  it.each([
    ["a run core could not class (none), still carrying the owner", sent("none", [OWNER], OWNER)],
    ["a run core could not class (none), nobody on its tasks", sent("none", [], OWNER)],
    ["system work (agent_service), still carrying the owner", sent("agent_service", [], OWNER)],
    ["system work (agent_service), nobody at all", sent("agent_service", [], null)],
    ["a person's run with the owner and a member on its tasks", sent("person", [OWNER, MEMBER], OWNER)],
    ["a person's run whose one person is someone else than core's", sent("person", [MEMBER], OWNER)],
    ["a person's run with no list sent", sent("person", undefined, OWNER)],
    ["a host that sent no restriction answer", { onBehalfOfUserId: OWNER, onBehalfOfKind: "person" as const, onBehalfOfPeople: [OWNER] }],
    ["a host that sent no person", {}],
    ["no context", undefined],
  ])("nobody: %s", (_label, actor) => {
    expect(actingPersonOf(actor)).toBeNull();
    if (actor && "onBehalfOfRestricted" in actor) expect(soleActingPersonId(hostActingPerson(actor))).toBeNull();
  });

  it("the one person of a person's call or run, with core's mark for him", () => {
    expect(actingPersonOf(sent("person", [OWNER], OWNER))).toEqual({ userId: OWNER, restricted: false });
    expect(actingPersonOf(sent("person", [MEMBER], MEMBER, true))).toEqual({ userId: MEMBER, restricted: true });
  });

  it("a core older than the class (no kind sent) keeps its person, as before", () => {
    expect(actingPersonOf(sent(undefined, undefined, OWNER))).toEqual({ userId: OWNER, restricted: false });
    expect(actingPersonOf(sent(undefined, undefined, null))).toBeNull();
  });
});

describe("callerPersonId: the guard's form (and the Drive relay's)", () => {
  const agent = (onBehalfOf?: Parameters<typeof soleActingPersonId>[0]) => ({ type: "agent" as const, userId: null, ...(onBehalfOf ? { onBehalfOf } : {}) });

  it("an agent run classed none or agent_service has no person, whoever core still sends", () => {
    expect(callerPersonId(agent({ userId: OWNER, restricted: false, kind: "none", origin: null, people: [OWNER] }))).toBeNull();
    expect(callerPersonId(agent({ userId: OWNER, restricted: false, kind: "agent_service", origin: "routine_schedule", people: [] }))).toBeNull();
  });

  it("an agent run with several people has no one person; with one, it is him", () => {
    expect(callerPersonId(agent({ userId: OWNER, restricted: false, kind: "person", origin: null, people: [OWNER, MEMBER] }))).toBeNull();
    expect(callerPersonId(agent({ userId: MEMBER, restricted: false, kind: "person", origin: null, people: [MEMBER] }))).toBe(MEMBER);
  });

  it("a signed-in person is himself; the host and an agent with no fields have none", () => {
    expect(callerPersonId({ type: "user", userId: MEMBER, onBehalfOf: { userId: MEMBER, restricted: false, kind: "person", origin: null, people: [MEMBER] } })).toBe(MEMBER);
    expect(callerPersonId({ type: "user", userId: "local-board", onBehalfOf: { userId: null, restricted: false, kind: "none", origin: null, people: [] } })).toBe("local-board");
    expect(callerPersonId({ type: "system", userId: null })).toBeNull();
    expect(callerPersonId(agent())).toBeNull();
  });
});

describe("no plugin reads onBehalfOfUserId itself", () => {
  const PLUGINS = join(PLUGIN_KIT_ROOT, "..");
  /**
   * Files that may read core's person directly:
   * - `acting-person.ts`: the one reader;
   * - `guard.ts`: the kit guard judges the host's person itself (`accessOf`, the restricted-person check), by design;
   * - `drive.ts`: forwards the host's fields to the CRM as they came (the Drive relay), never deciding with them;
   * - `testing.ts`: builds core's fields for tests; it does not read a host call.
   */
  const ALLOWED = new Set([
    "pib-plugin-kit/src/access/acting-person.ts",
    "pib-plugin-kit/src/access/guard.ts",
    "pib-plugin-kit/src/drive.ts",
    "pib-plugin-kit/src/access/testing.ts",
  ]);
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) return name === "node_modules" || name === "dist" ? [] : sources(p);
      return /\.(ts|tsx|js|mjs)$/.test(name) ? [p] : [];
    });
  /**
   * A read of core's person: the host field (`onBehalfOfUserId`), or the guard's caller form of it
   * (`caller.onBehalfOf.userId`, also `?.` and `!.`, or `onBehalfOf` copied into a variable and read later).
   */
  const READ = [
    /\.onBehalfOfUserId\b|\[\s*["']onBehalfOfUserId["']\s*\]|["']onBehalfOfUserId["']\s+in\b|\{[^}]*\bonBehalfOfUserId\b[^}]*\}\s*=[^=>]/,
    /\bonBehalfOf[?!]?\.userId\b|\bonBehalfOf\s*\?\.\s*\[\s*["']userId["']\s*\]/,
    /=\s*[\w.?!]*\bonBehalfOf\s*[;,)\n]|\{[^}]*\buserId\b[^}]*\}\s*=\s*[\w.?!]*\bonBehalfOf\b/,
  ];
  const reads = (text: string) => READ.some((re) => re.test(text));

  it("the scan catches each way to read core's person", () => {
    for (const line of [
      "const a = actor.onBehalfOfUserId;",
      "const a = actor[\"onBehalfOfUserId\"];",
      "const { onBehalfOfUserId } = actor;",
      "const a = caller.onBehalfOf?.userId ?? null;",
      "const a = caller.onBehalfOf!.userId;",
      "const a = check.caller.onBehalfOf.userId;",
      "const host = caller.onBehalfOf;",
      "const { userId } = caller.onBehalfOf ?? {};",
    ]) expect(reads(line), line).toBe(true);
    for (const line of ["caller.onBehalfOf = { userId: id, restricted };", "caller.onBehalfOf.people = [...ids];", "const userId = callerPersonId(caller);"]) {
      expect(reads(line), line).toBe(false);
    }
  });

  it("outside the kit reader, no source file reads the field", () => {
    const dirs = readdirSync(PLUGINS).filter((d) => (d.startsWith("plugin-") || d === "pib-plugin-kit") && statSync(join(PLUGINS, d, "src"), { throwIfNoEntry: false })?.isDirectory());
    expect(dirs.length).toBeGreaterThan(15);
    const offenders = dirs.flatMap((d) =>
      sources(join(PLUGINS, d, "src"))
        .map((f) => f.slice(PLUGINS.length + 1).replace(/\\/g, "/"))
        .filter((f) => !ALLOWED.has(f) && reads(readFileSync(join(PLUGINS, f), "utf8"))),
    );
    expect(offenders).toEqual([]);
  });
});
