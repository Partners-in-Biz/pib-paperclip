import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { heartbeatService } from "../heartbeat.js";
import {
  AGENT_SERVICE_WAKE_ORIGINS,
  coalescedWakeCause,
  causingRunIdsOfContext,
  readOtherCausingRunIds,
  stampWakeCausingActor,
  WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY,
  EVERY_WAKE_ORIGIN_DECIDED,
  REFUSED_WAKE_ORIGINS,
  SYSTEM_WAKE_ORIGINS,
  WAKE_CAUSE_CONTEXT_KEY,
  WAKE_CAUSING_ACTOR_CONTEXT_KEY,
  readWakeCause,
  systemCausingActor,
  wakeCausingActorFromActor,
  wakeCausingActorFromActorRef,
  wakeCausingActorFromStoredWake,
} from "./causing-actor.js";
import { mergeCoalescedContextSnapshot } from "./run-preparation.js";

type Heartbeat = ReturnType<typeof heartbeatService>;

// AC-A10, type half. The server typecheck fails if a wake without the causing
// actor compiles: `@ts-expect-error` is then an unused directive. The function
// is never called; only its types matter.
function wakeCallsThatMustNotCompile(heartbeat: Heartbeat) {
  // @ts-expect-error causingActor is required on every wake
  void heartbeat.wakeup("agent-1", { source: "on_demand", reason: "manual" });
  // @ts-expect-error the wake options themselves are required
  void heartbeat.wakeup("agent-1");
  // @ts-expect-error PAR-16697: an origin outside the closed union does not compile
  void heartbeat.wakeup("agent-1", { causingActor: systemCausingActor("made_up_origin") });
  // @ts-expect-error PAR-17144: the legacy literal without an origin does not compile
  void heartbeat.wakeup("agent-1", { causingActor: "system" });
  // @ts-expect-error PAR-17144: nor does a system actor without its origin
  void heartbeat.wakeup("agent-1", { causingActor: { type: "system" } });
  // @ts-expect-error PAR-16697: the actor-ref fallback must name its origin
  void wakeCausingActorFromActorRef({ actorType: "user", actorId: "user-1" });
  void heartbeat.wakeup("agent-1", { source: "on_demand", causingActor: systemCausingActor("routine_schedule") });
  void heartbeat.wakeup("agent-1", { causingActor: { type: "user", userId: "user-1" } });
  void heartbeat.wakeup("agent-1", { causingActor: { type: "agent", agentId: "agent-2", runId: null } });
}

describe("wake causing actor", () => {
  it("keeps the type-level check in the program", () => {
    expect(typeof wakeCallsThatMustNotCompile).toBe("function");
  });

  it("maps the signed-in actor of a request", () => {
    expect(wakeCausingActorFromActor({ actorType: "user", actorId: "user-1", agentId: null, runId: null, actorSource: "session" }))
      .toEqual({ type: "user", userId: "user-1" });
    expect(wakeCausingActorFromActor({ actorType: "agent", actorId: "agent-1", agentId: "agent-1", runId: "run-1", actorSource: "agent_jwt" }))
      .toEqual({ type: "agent", agentId: "agent-1", runId: "run-1" });
  });

  it("names an agent's run only when its run token proved it (PAR-17662 rule 2)", () => {
    expect(wakeCausingActorFromActor({ actorType: "agent", actorId: "agent-1", agentId: "agent-1", runId: "run-1", actorSource: "agent_key" }))
      .toEqual({ type: "agent", agentId: "agent-1", runId: null });
  });

  it("maps a generic actor reference, falling back to the caller's named origin", () => {
    expect(wakeCausingActorFromActorRef({ actorType: "agent", actorId: "agent-1" }, "unattributed"))
      .toEqual({ type: "agent", agentId: "agent-1", runId: null });
    expect(wakeCausingActorFromActorRef({ actorType: "system", actorId: "heartbeat_scheduler" }, "sla_watchdog_timer"))
      .toEqual({ type: "system", origin: "sla_watchdog_timer" });
    expect(wakeCausingActorFromActorRef({ actorType: "user", actorId: null }, "unattributed"))
      .toEqual({ type: "system", origin: "unattributed" });
    expect(wakeCausingActorFromActorRef(undefined, "routine_schedule")).toEqual({ type: "system", origin: "routine_schedule" });
  });

  it("reads a stored wake of the previous version, which has no causing actor", () => {
    const unattributed = { type: "system", origin: "unattributed" };
    expect(wakeCausingActorFromStoredWake({ requestedByActorType: null, requestedByActorId: null })).toEqual(unattributed);
    expect(wakeCausingActorFromStoredWake({})).toEqual(unattributed);
    expect(wakeCausingActorFromStoredWake({ requestedByActorType: "user", requestedByActorId: "board" }))
      .toEqual({ type: "user", userId: "board" });
    expect(wakeCausingActorFromStoredWake({ requestedByActorType: "unknown", requestedByActorId: "x" })).toEqual(unattributed);
  });

  it("keeps the origin of a stored system wake across replay", () => {
    const context = { [WAKE_CAUSE_CONTEXT_KEY]: { type: "system", origin: "blocked_issue_sweeper" } };
    expect(wakeCausingActorFromStoredWake({ requestedByActorType: "system", requestedByActorId: "blocked_issue_sweeper" }, context))
      .toEqual({ type: "system", origin: "blocked_issue_sweeper" });
    expect(wakeCausingActorFromStoredWake({ requestedByActorType: "system", requestedByActorId: "blocked_issue_sweeper" }, {}))
      .toEqual({ type: "system", origin: "unattributed" });
    // An origin outside the union is not read back.
    expect(readWakeCause({ [WAKE_CAUSE_CONTEXT_KEY]: { type: "system", origin: "made_up" } })).toBeNull();
    expect(readWakeCause({ [WAKE_CAUSE_CONTEXT_KEY]: { type: "user", userId: "u-1" } })).toEqual({ type: "user", userId: "u-1" });
  });

  it("keeps storedCause.runId on replay when wakeCausingActor is absent and actor columns match (PAR-18292)", () => {
    const storedContext = {
      [WAKE_CAUSE_CONTEXT_KEY]: { type: "agent", agentId: "agent-1", runId: "run-1" },
    };
    expect(
      wakeCausingActorFromStoredWake(
        { requestedByActorType: "agent", requestedByActorId: "agent-1" },
        storedContext,
      ),
    ).toEqual({ type: "agent", agentId: "agent-1", runId: "run-1" });
  });

  it("ignores mismatched storedCause and preserves H1 wakeCausingActor stamp precedence (PAR-18292)", () => {
    const mismatchedAgent = {
      [WAKE_CAUSE_CONTEXT_KEY]: { type: "agent", agentId: "agent-other", runId: "run-1" },
    };
    expect(
      wakeCausingActorFromStoredWake(
        { requestedByActorType: "agent", requestedByActorId: "agent-1" },
        mismatchedAgent,
      ),
    ).toEqual({ type: "agent", agentId: "agent-1", runId: null });

    const mismatchedType = {
      [WAKE_CAUSE_CONTEXT_KEY]: { type: "user", userId: "agent-1" },
    };
    expect(
      wakeCausingActorFromStoredWake(
        { requestedByActorType: "agent", requestedByActorId: "agent-1" },
        mismatchedType,
      ),
    ).toEqual({ type: "agent", agentId: "agent-1", runId: null });

    const bothPresent = {
      [WAKE_CAUSING_ACTOR_CONTEXT_KEY]: { type: "agent", agentId: "agent-1", runId: "run-stamped" },
      [WAKE_CAUSE_CONTEXT_KEY]: { type: "agent", agentId: "agent-1", runId: "run-stored-cause" },
    };
    expect(
      wakeCausingActorFromStoredWake(
        { requestedByActorType: "agent", requestedByActorId: "agent-1" },
        bothPresent,
      ),
    ).toEqual({ type: "agent", agentId: "agent-1", runId: "run-stamped" });
  });
});

// PAR-16697 stage 1, structural test: every origin is either in the service
// list or in the refused list, never both. The build half is
// `EVERY_WAKE_ORIGIN_DECIDED`, which stops compiling when an origin is in
// neither list.
describe("system wake origins (PAR-16697 structural)", () => {
  it("decides every origin of the union exactly once", () => {
    expect(EVERY_WAKE_ORIGIN_DECIDED).toBe(true);
    const service = new Set<string>(AGENT_SERVICE_WAKE_ORIGINS);
    const refused = new Set<string>(REFUSED_WAKE_ORIGINS);
    for (const origin of SYSTEM_WAKE_ORIGINS) {
      expect(service.has(origin) !== refused.has(origin), origin).toBe(true);
    }
    expect(service.size + refused.size).toBe(SYSTEM_WAKE_ORIGINS.length);
  });

  it("pins the service list to the plan's five origins", () => {
    expect([...AGENT_SERVICE_WAKE_ORIGINS].sort()).toEqual([
      "blocked_issue_sweeper",
      "plugin_job",
      "recovery_liveness",
      "routine_schedule",
      "sla_watchdog_timer",
    ]);
  });
});

// PAR-16697 stage 1: every system site in server source names its origin. The
// legacy literal `"system"` no longer compiles (PAR-17144, see
// `wakeCallsThatMustNotCompile`); this scan also catches a cast around it.
describe("system wake sites name their origin (PAR-16697 structural)", () => {
  const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(full);
      return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : [];
    });
  }

  const legacy = /causingActor\??\s*[:=]\s*"system"|causingActor\b[^;,\n]*?(\?\?|\|\|)\s*"system"|:\s*WakeCausingActor\s*=\s*"system"|"system"\s+as\s+const\s+satisfies\s+WakeCausingActor|SYSTEM_CAUSING_ACTOR/;

  // One row per way to write a causing actor without an origin (PAR-13205).
  it.each([
    'causingActor: "system",',
    'causingActor:"system"',
    'causingActor?: "system"',
    'causingActor: input.actor ?? "system",',
    'const causingActor = "system";',
    'causingActor = flag || "system";',
    'const fallback: WakeCausingActor = "system";',
    'export const X = "system" as const satisfies WakeCausingActor;',
    'causingActor: SYSTEM_CAUSING_ACTOR,',
  ])("the scan catches %s", (line) => {
    expect(legacy.test(line)).toBe(true);
  });

  it.each([
    'causingActor: systemCausingActor("routine_schedule"),',
    'requestedByActorType: "system",',
    'causingActor: { type: "system", origin: "unattributed" },',
    'causingActor: systemCausingActor("chat_completion"), requestedByActorType: "system", requestedByActorId: "x",',
  ])("the scan lets %s pass", (line) => {
    expect(legacy.test(line)).toBe(false);
  });

  it("finds no causing actor without an origin in server source outside tests", () => {
    const offenders = sourceFiles(SERVER_SRC).flatMap((file) =>
      readFileSync(file, "utf8").split("\n").flatMap((line, index) =>
        legacy.test(line) ? [`${path.relative(SERVER_SRC, file)}:${index + 1}`] : []));
    expect(offenders).toEqual([]);
  });
});

// PAR-16697 stage 1 (review PAR-16711): coalescing keeps the strongest cause.
describe("coalesced wake cause", () => {
  const ctx = (cause: unknown) => ({ [WAKE_CAUSE_CONTEXT_KEY]: cause });
  const user = { type: "user", userId: "u-1" };
  const agent = { type: "agent", agentId: "a-1", runId: "r-1" };
  const system = { type: "system", origin: "blocked_issue_sweeper" };

  it.each([
    ["user, then system", user, system, user],
    ["user, then agent", user, agent, user],
    ["agent, then system", agent, system, agent],
    ["system, then user", system, user, user],
    ["system, then agent", system, agent, agent],
    ["user, then another user", user, { type: "user", userId: "u-2" }, { type: "user", userId: "u-2" }],
    ["system, then another system", system, { type: "system", origin: "routine_schedule" }, { type: "system", origin: "routine_schedule" }],
    ["user, then none", user, undefined, user],
    ["none, then system", undefined, system, system],
    ["user, then a malformed cause", user, { type: "system", origin: "made_up" }, user],
  ])("%s", (_name, existing, incoming, expected) => {
    expect(coalescedWakeCause(ctx(existing), ctx(incoming))).toEqual(expected);
  });

  it("is null when neither context has a cause", () => {
    expect(coalescedWakeCause({}, {})).toBeNull();
  });

  // PAR-22389: the causing run that is not kept stays in the context.
  it("keeps every other causing run once, over several wakes", () => {
    const from = (runId: string) => ctx({ type: "agent", agentId: "a-1", runId });
    const others = (context: Record<string, unknown>) => context[WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY];
    let context = mergeCoalescedContextSnapshot(from("r-1"), from("r-1"));
    expect(context).not.toHaveProperty(WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY);
    context = mergeCoalescedContextSnapshot(context, from("r-2"));
    expect(others(context)).toEqual(["r-1"]);
    context = mergeCoalescedContextSnapshot(context, ctx(user));
    expect(others(context)).toEqual(["r-1", "r-2"]);
    context = mergeCoalescedContextSnapshot(context, from("r-3"));
    context = mergeCoalescedContextSnapshot(context, ctx(system));
    expect(others(context)).toEqual(["r-1", "r-2", "r-3"]);
    expect(causingRunIdsOfContext(context)).toEqual(["r-1", "r-2", "r-3"]);
    // A run that becomes the wake cause again is no longer an other one.
    expect(others(mergeCoalescedContextSnapshot(from("r-1"), { ...from("r-2"), [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: ["r-1"] })))
      .toEqual(["r-1"]);
    expect(others(mergeCoalescedContextSnapshot({ ...from("r-1"), [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: ["r-2"] }, from("r-2"))))
      .toEqual(["r-1"]);
  });

  it("strips a caller's value from a new wake and ignores malformed ones", async () => {
    const context: Record<string, unknown> = { [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: ["forged"] };
    await stampWakeCausingActor({} as never, "company-1", [context], { type: "system", origin: "routine_schedule" });
    expect(context).not.toHaveProperty(WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY);
    expect(readOtherCausingRunIds({ [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: "r-1" })).toEqual([]);
    expect(readOtherCausingRunIds({ [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: [null, 1, " ", "r-1", "r-1"] })).toEqual(["r-1"]);
  });
});

// PAR-22389: a replay that does not name the stored causing runs loses them.
describe("replays of a stored wake", () => {
  /** Every `enqueueWakeup(` / `wakeup(` call of a source text, with its top-level arguments. */
  function wakeCalls(source: string) {
    return [...source.matchAll(/(?<!function )\b(?:enqueueWakeup|wakeup)\(/g)].map((match) => {
      const start = match.index! + match[0].length;
      const args: string[] = [];
      let depth = 1;
      let from = start;
      let index = start;
      for (; index < source.length && depth > 0; index += 1) {
        const char = source[index]!;
        if ("([{".includes(char)) depth += 1;
        else if (")]}".includes(char)) depth -= 1;
        if ((char === "," && depth === 1) || depth === 0) {
          args.push(source.slice(from, index).trim());
          from = index + 1;
        }
      }
      return { line: source.slice(0, start).split("\n").length, args: args.filter(Boolean) };
    });
  }

  // A replay hands the stored wake's id over as the third argument, or reads the stored wake or its context.
  function isReplay(call: { args: string[] }) {
    return /\bcausingActor\b/.test(call.args[1] ?? "") &&
      (call.args.length > 2 || /wakeCausingActorFromStoredWake\(|_paperclipWakeContext|DEFERRED_WAKE_CONTEXT_KEY/.test(call.args[1]!));
  }

  it("tells a replay from a new wake", () => {
    const [fresh, byId, byContext] = wakeCalls(`
      await enqueueWakeup(a, { causingActor: actor, payload: { issueId } });
      await enqueueWakeup(a, { causingActor: actor, payload: { issueId } }, wake.id);
      await wakeup(a, { causingActor: actor, contextSnapshot: { ...parse(payload._paperclipWakeContext) } });
    `);
    expect([fresh, byId, byContext].map((call) => isReplay(call!))).toEqual([false, true, true]);
  });

  it("pass its causing runs on everywhere in the server", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const replays = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.includes("__tests__"))
      .flatMap((file) => wakeCalls(readFileSync(path.join(root, file), "utf8")).filter(isReplay)
        .map((call) => ({ at: `${file}:${call.line}`, options: call.args[1]! })));
    expect(replays.length).toBeGreaterThanOrEqual(7);
    expect(replays.filter(({ options }) => !/replayedCausingRunIds: causingRunIdsOfContext\(/.test(options)).map(({ at }) => at)).toEqual([]);
  });
});
