import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { agentFileRoots, agents, type Db } from "@paperclipai/db";
import {
  readPaperclipSkillSyncPreference, resolveLegacyPaperclipDesiredSkillNames, resolvePaperclipDesiredSkillNames,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";
import { agentFileStore } from "../agent-file-store.js";
import { authorizeInstructionRead } from "../agent-instruction-authorization.js";
import { durableAgentFilesEnabled } from "../agent-file-durability.js";
import { agentInstructionsBundleMode, deriveBundleState, resolveManagedInstructionsRoot } from "../agent-instructions.js";
import type { AuthorizationActor } from "../authorization.js";
import type { companySkillService } from "../company-skills.js";
import { skillVersionSelectionMap } from "../runtime-skill-selections.js";
import { withSkillActor } from "../skill-access.js";
import type { VoiceRunProfile } from "./voice-run-profile.js";

/**
 * Light preparation for voice turns (plan PAR-15073 rev 4, 5.4 "Light preparation", decision D5; PAR-15303).
 *
 * - Secrets (D5): a voice turn's secret bindings are dropped before resolution, so no secret value is
 *   decrypted for it and nothing decrypted is ever cached. Plain values stay.
 * - GitHub: the GitHub environment and launchers are skipped (a chat has no repository work).
 * - Reuse by content hash (local `hermes_local` runs): the reconciled skill set, keyed by the desired skills and
 *   versions and checked against a fingerprint of the skill rows and installed folders; one read-only copy of
 *   the managed instruction files per bundle hash. A matching hash skips the phase; a miss runs it in full.
 *
 * The cache is process-local and holds keys, ids, paths and hashes only. Entries expire after
 * {@link VOICE_PREPARATION_TTL_MS}, so a full reconcile and a locked, authorized instruction read happen at
 * least that often. {@link prefillVoicePreparation} is the call-start entry point (M3f, PAR-15332).
 */

export const VOICE_PREPARATION_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 256;
const MAX_WALK_ENTRIES = 4_000;
const MAX_WALK_BYTES = 64 * 1024 * 1024;
/** Instruction copies kept per agent: a turn that read the previous bundle may still be running. */
const KEPT_INSTRUCTION_COPIES = 3;

/** What light preparation changes for one run. Null for every run that is not a voice turn. */
export type LightPreparation = {
  secrets: "none";
  skipGitHub: true;
  /** Skills and instructions are reused by content hash. */
  reuse: boolean;
  cache: VoicePreparationCache;
};

export function lightPreparationForRun(
  profile: VoiceRunProfile | null, adapterType: string, cache: VoicePreparationCache,
): LightPreparation | null {
  if (!profile || profile.preparation !== "light") return null;
  return { secrets: profile.secrets, skipGitHub: true, reuse: adapterType === "hermes_local", cache };
}

// ── Secrets (D5) ───────────────────────────────────────────────────────────

const SECRET_BINDING_TYPES = new Set(["secret_ref", "user_secret_ref"]);

function isSecretBinding(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && SECRET_BINDING_TYPES.has(String((value as { type?: unknown }).type));
}

/** An env binding map without its secret bindings. Null when nothing is left. */
export function withoutSecretEnvBindings(env: unknown): Record<string, unknown> | null {
  if (typeof env !== "object" || env === null || Array.isArray(env)) return null;
  const kept = Object.fromEntries(Object.entries(env).filter(([, binding]) => !isSecretBinding(binding)));
  return Object.keys(kept).length > 0 ? kept : null;
}

/** An adapter config without secret bindings, in `env` and in top-level secret fields. */
export function withoutSecretConfigBindings(config: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (key === "env") kept.env = withoutSecretEnvBindings(value) ?? {};
    else if (!isSecretBinding(value)) kept[key] = value;
  }
  return kept;
}

/**
 * The four places a run's secret bindings enter `resolveExecutionRunAdapterConfig`, in one call so that a voice turn
 * (profile `secrets: "none"`, decision D5) strips all of them or none. A typed turn passes through untouched.
 */
export function secretFreeResolutionInputs<E, P, R, C extends Record<string, unknown>>(
  light: Pick<LightPreparation, "secrets"> | null,
  inputs: { environmentEnv: E; projectEnv: P; routineEnv: R; executionRunConfig: C },
) {
  if (light?.secrets !== "none") return inputs;
  return {
    environmentEnv: withoutSecretEnvBindings(inputs.environmentEnv) as E | null,
    projectEnv: withoutSecretEnvBindings(inputs.projectEnv) as P | null,
    routineEnv: withoutSecretEnvBindings(inputs.routineEnv) as R | null,
    executionRunConfig: withoutSecretConfigBindings(inputs.executionRunConfig) as C,
  };
}

/** The GitHub environment of a voice turn: its env passes on as is, without a child process (a chat has no repository). */
export function plainEnvOnly(env: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(typeof env === "object" && env !== null ? env : {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

// ── Cache ──────────────────────────────────────────────────────────────────

export type CachedSkillSelection = {
  entries: PaperclipSkillEntry[];
  selected: Array<{ key: string; versionId: string | null }>;
  skillVersions: Record<string, string | null>;
  fingerprints: Record<string, string>;
};

export type CachedInstructionCopy = { root: string; entryFile: string; hash: string; userId: string | null };

function boundedTtlMap<T>(now: () => number, ttlMs: number) {
  const entries = new Map<string, { value: T; expiresAt: number }>();
  return {
    get(key: string): T | null {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now()) { entries.delete(key); return null; }
      return entry.value;
    },
    set(key: string, value: T) {
      entries.delete(key);
      entries.set(key, { value, expiresAt: now() + ttlMs });
      while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    },
    delete(key: string) { entries.delete(key); },
    values: () => [...entries.values()].map((entry) => entry.value),
  };
}

export type VoicePreparationCache = ReturnType<typeof createVoicePreparationCache>;

export function createVoicePreparationCache(options: { now?: () => number; ttlMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? VOICE_PREPARATION_TTL_MS;
  const skills = boundedTtlMap<CachedSkillSelection>(now, ttlMs);
  const instructions = boundedTtlMap<CachedInstructionCopy>(now, ttlMs);
  return {
    skills,
    instructions,
    /** Everything held: keys, ids, paths and hashes, never an env value. */
    snapshot: () => ({ skills: skills.values(), instructions: instructions.values() }),
  };
}

/** The process-wide cache the heartbeat and the call-start route share (keys carry the company and agent). */
export const sharedVoicePreparationCache = createVoicePreparationCache();

function sha256(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest("hex");
}

// ── Skills ─────────────────────────────────────────────────────────────────

export type SkillFingerprints = (keys: string[]) => Promise<Map<string, string>>;

/** The reuse key: who reads, which agent and adapter, the desired skills and versions, the pin switch. */
export function voiceSkillReuseKey(input: {
  companyId: string; agentId: string; adapterType: string; responsibleUserId: string | null;
  config: Record<string, unknown>; versionPinsEnabled: boolean;
}): string {
  return sha256({ companyId: input.companyId, agentId: input.agentId, adapterType: input.adapterType,
    user: input.responsibleUserId, preference: readPaperclipSkillSyncPreference(input.config).desiredSkillEntries,
    pins: input.versionPinsEnabled });
}

/** A cached selection whose skills still fingerprint the same and whose version folders exist; else null. */
export async function reusableVoiceSkills(
  cache: VoicePreparationCache, key: string, fingerprints: SkillFingerprints,
): Promise<CachedSkillSelection | null> {
  const cached = cache.skills.get(key);
  if (!cached) return null;
  const keys = Object.keys(cached.fingerprints);
  const current = await fingerprints(keys);
  const same = keys.length === cached.selected.length && keys.every((name) => current.get(name) === cached.fingerprints[name]);
  const present = same && (await Promise.all(cached.entries.map((entry) =>
    fs.stat(entry.source).then((stat) => stat.isDirectory(), () => false)))).every(Boolean);
  if (!present) { cache.skills.delete(key); return null; }
  return structuredClone(cached);
}

type VoiceSkills = Pick<ReturnType<typeof companySkillService>, "withRuntimeSkillEntries" | "runtimeSkillReuseFingerprints">;

/** Skill fingerprints read with one actor's skill visibility. */
export function voiceSkillFingerprints(skills: VoiceSkills, actor: AuthorizationActor, companyId: string): SkillFingerprints {
  return (keys) => withSkillActor(actor, () => skills.runtimeSkillReuseFingerprints(companyId, keys));
}

/**
 * The selection a voice turn reconciles in full: the agent's desired skills, as a typed turn without mentioned,
 * environment, saved or pinned-test skills selects them. Stored for reuse when nothing changed while it ran.
 */
export async function reconcileVoiceSkills(cache: VoicePreparationCache, skills: VoiceSkills, input: {
  key: string; companyId: string; adapterType: string; config: Record<string, unknown>;
  versionPinsEnabled: boolean; actor: AuthorizationActor;
}): Promise<Omit<CachedSkillSelection, "fingerprints">> {
  const fingerprints = voiceSkillFingerprints(skills, input.actor, input.companyId);
  const preference = readPaperclipSkillSyncPreference(input.config);
  const before = await fingerprints(preference.desiredSkills);
  let selected: CachedSkillSelection["selected"] = [];
  let skillVersions: CachedSkillSelection["skillVersions"] = {};
  const entries = await withSkillActor(input.actor, () => skills.withRuntimeSkillEntries(input.companyId, {
    versionSelections: skillVersionSelectionMap(preference.desiredSkillEntries, { versionPinsEnabled: input.versionPinsEnabled }),
    snapshotLatest: true, selectionConfig: input.config, includeLegacy: input.adapterType !== "paperclip_runner",
    selectVersions: async (available) => {
      const desired = input.adapterType === "paperclip_runner"
        ? resolvePaperclipDesiredSkillNames(input.config, available)
        : resolveLegacyPaperclipDesiredSkillNames(input.config, available);
      const availableKeys = new Set(available.map((entry) => entry.key));
      const selectedKeys = new Set(desired.filter((name) => availableKeys.has(name)));
      const resolved = available.filter((entry) => selectedKeys.has(entry.key));
      selected = resolved.map((entry) => ({ key: entry.key, versionId: entry.versionId ?? null }));
      skillVersions = Object.fromEntries(resolved.map((entry) => [entry.key, entry.versionId ?? entry.currentVersionId ?? null]));
      return selectedKeys;
    },
  }, (list) => list));
  const selection = { entries, selected, skillVersions };
  await storeVoiceSkills(cache, input.key, fingerprints, before, selection);
  return selection;
}

/** A fingerprint is `<row hash>:<folder hash>`; only the folder part must hold still while a reconcile runs. */
const folderPart = (fingerprint: string) => fingerprint.slice(fingerprint.indexOf(":") + 1);

/**
 * Stores a reconciled selection when nothing changed while it ran: the fingerprints taken before the reconcile
 * must equal the ones after it for every key both saw. A missing skill is never stored.
 */
export async function storeVoiceSkills(
  cache: VoicePreparationCache, key: string, fingerprints: SkillFingerprints,
  before: Map<string, string>, selection: Omit<CachedSkillSelection, "fingerprints">,
) {
  if (selection.entries.some((entry) => entry.sourceStatus === "missing")) return;
  const after = await fingerprints(selection.selected.map((entry) => entry.key));
  if (after.size !== selection.selected.length) return;
  for (const [name, value] of after) if (before.has(name) && folderPart(before.get(name)!) !== folderPart(value)) return;
  cache.skills.set(key, structuredClone({ ...selection, fingerprints: Object.fromEntries(after) }));
}

// ── Instructions ───────────────────────────────────────────────────────────

type AgentRow = typeof agents.$inferSelect;

/** Sorted kind, path, mode and content hash of a directory. Null for links, missing roots or trees over the bounds. */
export async function hashInstructionDirectory(root: string): Promise<string | null> {
  const lines: string[] = [];
  let bytes = 0;
  const walk = async (relative: string): Promise<boolean> => {
    for (const name of (await fs.readdir(path.join(root, relative))).sort()) {
      const rel = relative ? `${relative}/${name}` : name;
      const stat = await fs.lstat(path.join(root, rel));
      if (stat.isSymbolicLink() || lines.length >= MAX_WALK_ENTRIES) return false;
      if (stat.isDirectory()) { lines.push(`d ${rel}`); if (!await walk(rel)) return false; continue; }
      if (!stat.isFile()) return false;
      bytes += stat.size;
      if (bytes > MAX_WALK_BYTES) return false;
      lines.push(`f ${rel} ${sha256(await fs.readFile(path.join(root, rel)))}`);
    }
    return true;
  };
  try {
    if (!(await fs.stat(root)).isDirectory()) return null;
    return await walk("") ? sha256(lines.join("\n")) : null;
  } catch {
    return null;
  }
}

/** Where the read-only voice copies of one agent's instruction files live. */
export function voiceInstructionCopiesRoot(agent: Pick<AgentRow, "id" | "companyId" | "name" | "adapterConfig">) {
  return path.join(path.dirname(resolveManagedInstructionsRoot(agent)), "file-sync", "voice");
}

/** The local projection may be read without the agent lock only when it is current with the durable head. */
async function canonicalProjectionCurrent(db: Db, agent: AgentRow, root: string): Promise<boolean> {
  const [head] = await db.select({ generation: agentFileRoots.generation }).from(agentFileRoots)
    .where(and(eq(agentFileRoots.companyId, agent.companyId), eq(agentFileRoots.agentId, agent.id)));
  if (!head) return !durableAgentFilesEnabled();
  const marker = await fs.readFile(path.join(path.dirname(root), "file-sync", "durable-generation"), "utf8").catch(() => null);
  return marker === head.generation;
}

function actorUserId(actor: AuthorizationActor): string | null {
  return actor.type === "board" ? actor.userId ?? null : actor.onBehalfOfUserId ?? null;
}

/**
 * One read-only copy of the agent's managed instruction files per bundle content hash. Null when the bundle is
 * not managed: the run then prepares its instructions as a typed run does.
 *
 * Every call checks the reader's current authority first (the same read authorization as a typed turn's copy).
 * A hit needs the same person, a current local projection, and both the canonical files and the copy to hash to
 * the cached value. A miss copies under the agent file lock.
 * The copy is never collected back: a voice turn saves no instruction edits.
 */
export async function reuseOrCopyVoiceInstructions(
  db: Db, cache: VoicePreparationCache, agent: AgentRow, actor: AuthorizationActor,
): Promise<(CachedInstructionCopy & { reused: boolean }) | null> {
  if (agentInstructionsBundleMode(agent) !== "managed") return null;
  const canonical = resolveManagedInstructionsRoot(agent);
  const entryFile = deriveBundleState(agent).entryFile;
  const userId = actorUserId(await authorizeInstructionRead(db, actor, { companyId: agent.companyId, id: agent.id }));
  const key = `${agent.companyId}:${agent.id}`;
  const cached = cache.instructions.get(key);
  if (cached && cached.entryFile === entryFile && userId !== null && cached.userId === userId
    && await canonicalProjectionCurrent(db, agent, canonical)) {
    const [current, copy] = await Promise.all([hashInstructionDirectory(canonical), hashInstructionDirectory(cached.root)]);
    if (current === cached.hash && copy === cached.hash) return { ...cached, reused: true };
  }
  cache.instructions.delete(key);
  const copies = voiceInstructionCopiesRoot(agent);
  const staging = path.join(copies, `.staging-${randomUUID()}`);
  await fs.mkdir(copies, { recursive: true, mode: 0o700 });
  try {
    const bound = await agentFileStore(db).locked(agent.companyId, agent.id, actor, false, async (_tx, _agent, root, boundActor) => {
      await fs.cp(root, staging, { recursive: true, verbatimSymlinks: true });
      return boundActor;
    });
    const hash = await hashInstructionDirectory(staging);
    if (!hash) return null;
    const root = path.join(copies, hash);
    await placeInstructionCopy(staging, root, hash);
    const now = new Date();
    await fs.utimes(root, now, now);
    await pruneInstructionCopies(copies, hash);
    const value = { root, entryFile, hash, userId: actorUserId(bound) };
    if (value.userId) cache.instructions.set(key, value);
    return { ...value, reused: false };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

/**
 * Moves a staged copy to its hash folder. A call start and the first turn of that call can copy the same bundle at
 * once (M3f), so a folder that already holds the same hash is kept, never removed under a run that reads it. Only a
 * folder with other content is replaced.
 */
export async function placeInstructionCopy(staging: string, root: string, hash: string) {
  if (await hashInstructionDirectory(root) === hash) return;
  try {
    await fs.rename(staging, root);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
  }
  if (await hashInstructionDirectory(root) === hash) return;
  await fs.rm(root, { recursive: true, force: true });
  await fs.rename(staging, root);
}

async function pruneInstructionCopies(copies: string, keep: string) {
  const names = (await fs.readdir(copies).catch(() => [] as string[])).filter((name) => /^[a-f0-9]{64}$/.test(name) && name !== keep);
  const dated = await Promise.all(names.map(async (name) => ({ name, mtime: (await fs.stat(path.join(copies, name)).catch(() => null))?.mtimeMs ?? 0 })));
  dated.sort((a, b) => b.mtime - a.mtime);
  for (const { name } of dated.slice(KEPT_INSTRUCTION_COPIES - 1)) await fs.rm(path.join(copies, name), { recursive: true, force: true });
}

/** The line a voice turn's prompt gets in place of the working-copy guidance. */
export const VOICE_INSTRUCTION_COPY_GUIDANCE =
  "Your agent files for this voice turn are a read-only copy: edits to them are not saved. If they need a change, make a task for it.";

// ── Call start (M3f) ───────────────────────────────────────────────────────

export type VoicePrefillDependencies = {
  cache: VoicePreparationCache;
  skills: VoiceSkills;
  versionPinsEnabled: () => Promise<boolean>;
};

/**
 * Fills the reuse cache for a chat before its first voice turn, without a run: the reconciled skill set and the
 * instruction copy, read with the person's own authority. Returns what each phase did. The chat's workspace is
 * bound when the chat opens, so there is nothing to fill for it.
 */
export async function prefillVoicePreparation(db: Db, deps: VoicePrefillDependencies, input: {
  companyId: string; agentId: string; userId: string;
}): Promise<{ skills: "reused" | "filled" | "skipped"; instructions: "reused" | "filled" | "skipped" }> {
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.agentId)));
  if (!agent || agent.adapterType !== "hermes_local") return { skills: "skipped", instructions: "skipped" };
  const actor: AuthorizationActor = { type: "board", userId: input.userId, source: "session" } as AuthorizationActor;
  const config = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  const versionPinsEnabled = await deps.versionPinsEnabled();
  const key = voiceSkillReuseKey({ companyId: agent.companyId, agentId: agent.id, adapterType: agent.adapterType,
    responsibleUserId: input.userId, config, versionPinsEnabled });
  let skills: "reused" | "filled" | "skipped" = "skipped";
  if (await reusableVoiceSkills(deps.cache, key, voiceSkillFingerprints(deps.skills, actor, agent.companyId))) skills = "reused";
  else {
    await reconcileVoiceSkills(deps.cache, deps.skills, { key, companyId: agent.companyId, adapterType: agent.adapterType,
      config, versionPinsEnabled, actor });
    if (deps.cache.skills.get(key)) skills = "filled";
  }
  const copy = await reuseOrCopyVoiceInstructions(db, deps.cache, agent, actor);
  return { skills, instructions: copy ? (copy.reused ? "reused" : "filled") : "skipped" };
}
