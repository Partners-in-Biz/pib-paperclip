/**
 * The Drive save route for producer plugins (kit `driveSave`), PAR-8114.
 *
 * The host delivers a plugin's emit as `plugin.<emitterId>.<name>` and refuses emits whose name starts with
 * `plugin.`. So the CRM subscribes to `plugin.<producer>.drive.save-requested` for each known producer (the host has
 * only a trailing wildcard), accepts only those producers, and replies with the bare `drive.file.saved` /
 * `drive.file.failed`, which the host delivers as `plugin.partnersinbiz.crm.drive.file.*` (what the kit listens on).
 * The company comes from the event, which the host checks against the producer, and decides which Drive is written.
 *
 * The acting person (PAR-16004, G12): a save made inside a producer's guarded call carries `actingCaller` (kit
 * `driveSave`). The route decides him as if he had called `drive_file_save`; under a `linked` decision the resolved
 * project must be one of his companies' projects, else the answer is the same as for an unknown project. A save with
 * no `actingCaller` (a job, a catch-up) keeps today's answer; a malformed one is refused.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { callerPersonId, DRIVE_EVENTS, DRIVE_PRODUCER_PLUGINS, type AccessCaller, type AccessCheck } from "@partnersinbiz/pib-plugin-kit";
import type { Viewer } from "../domain.js";
import { requireDriveEntity, resolveProducerSaveProject } from "./tools.js";
import { saveDriveFile } from "./save.js";
import { registerProducerRoute, type ProducerRequest } from "./producer-route.js";

type RouteCtx = Pick<PluginContext, "events" | "logger">;

export interface DriveSaveRouteDeps {
  resolveProject: (ctx: any, companyId: string, client: { kind?: string; clientKind?: string; clientRef?: string; ownWork?: boolean; projectId?: string }) => Promise<string | null | undefined>;
  save: (ctx: any, viewer: Parameters<typeof saveDriveFile>[1], input: Parameters<typeof saveDriveFile>[2]) => Promise<{ status: string; driveFileId?: string; url?: string; hint?: string }>;
  /** Clock for the timing logs; tests pin it. */
  now?: () => number;
  /**
   * The CRM guard's decision for the save's acting person, as a `tool:drive_file_save` call (the worker wires
   * `guard.decide`). Unset: a save that names a person is refused (fail closed).
   */
  decide?: (companyId: string, caller: AccessCaller) => Promise<{ check: AccessCheck } | { refused: string }>;
  /** Throws when the project is not one of the viewer's companies' projects (default `requireDriveEntity`). */
  requireProject?: (ctx: unknown, viewer: Viewer, projectId: string) => Promise<void>;
}

const DEFAULT_DEPS: DriveSaveRouteDeps = {
  resolveProject: resolveProducerSaveProject as DriveSaveRouteDeps["resolveProject"],
  save: saveDriveFile as unknown as DriveSaveRouteDeps["save"],
  requireProject: (ctx, viewer, projectId) => requireDriveEntity(ctx as PluginContext, viewer, "project", projectId),
};

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const idOrNull = (value: unknown): string | null | false => (value === null ? null : typeof value === "string" && value.trim() ? value.trim() : false);

/**
 * `actingCaller` from a producer's save in the guard's form: `undefined` when absent, `null` when malformed. Only a
 * person or an agent: the kit never sends the host (`system`), so one that says so is malformed.
 */
export function parseActingCaller(raw: unknown): AccessCaller | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== "user" && r.type !== "agent") return null;
  const userId = idOrNull(r.userId);
  const agentId = idOrNull(r.agentId);
  const runId = idOrNull(r.runId);
  if (userId === false || agentId === false || runId === false) return null;
  const caller: AccessCaller = { type: r.type, userId, agentId, runId };
  if (r.onBehalfOf !== undefined) {
    const o = r.onBehalfOf as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.restricted !== "boolean") return null;
    const onBehalfOfUserId = idOrNull(o.userId);
    if (onBehalfOfUserId === false) return null;
    caller.onBehalfOf = { userId: onBehalfOfUserId, restricted: o.restricted };
    if (o.kind !== undefined) {
      // PAR-16697 stage 3c: the run's class and people, as core sent them to the producer (kit `actingCallerNow`), so
      // the guard judges the save as the agent's own `drive_file_save` call. Anything off-form is refused. Trusting
      // `agent_service` widens nothing: a producer that leaves `actingCaller` out gets today's unchecked save anyway.
      if (o.kind !== "person" && o.kind !== "agent_service" && o.kind !== "none") return null;
      const origin = o.origin === undefined ? null : idOrNull(o.origin);
      if (origin === false) return null;
      caller.onBehalfOf = { ...caller.onBehalfOf, kind: o.kind, origin };
      if (o.people !== undefined) {
        if (!Array.isArray(o.people)) return null;
        const people = o.people.map(idOrNull);
        if (people.some((id) => typeof id !== "string")) return null;
        caller.onBehalfOf.people = [...new Set(people as string[])];
      }
      return caller;
    }
    if (o.origin !== undefined || o.people !== undefined) return null;
    // The old relay form (a producer on a kit before 3c) has no class. The guard judges an agent by kind and people
    // since stage 3a, so an agent's save keeps today's verdict: as a person's call by that one person, and with no
    // person unclassed (refused). Never system work.
    if (caller.type === "agent") {
      caller.onBehalfOf = onBehalfOfUserId
        ? { ...caller.onBehalfOf, kind: "person", origin: null, people: [onBehalfOfUserId] }
        : { ...caller.onBehalfOf, kind: "none", origin: null, people: [] };
    }
  }
  return caller;
}

/** The person this save works for: refused (with why), or his viewer limit (`undefined`: scope `all`, today's path). */
type ActingLimit = { refused: string } | { viewer: Viewer | undefined };

export function registerDriveSaveRoute(ctx: RouteCtx, partialDeps: Partial<DriveSaveRouteDeps> = {}, producers: readonly string[] = DRIVE_PRODUCER_PLUGINS): void {
  // Producer allowlist, host-set company and bare reply names all live in registerProducerRoute.
  const deps: DriveSaveRouteDeps = { ...DEFAULT_DEPS, ...partialDeps };
  const now = deps.now ?? Date.now;
  const requireProject = deps.requireProject ?? DEFAULT_DEPS.requireProject!;
  const actingLimit = async (companyId: string, raw: unknown): Promise<ActingLimit> => {
    const caller = parseActingCaller(raw);
    if (caller === undefined) return { viewer: undefined };
    if (caller === null) return { refused: "The save names its person in a form the CRM does not accept" };
    if (!deps.decide) return { refused: "The CRM cannot check the person this save works for" };
    const r = await deps.decide(companyId, caller);
    if ("refused" in r) return r;
    const { decision } = r.check;
    if (decision.scope !== "linked") return { viewer: undefined };
    // The kit's one reader (PAR-16697 stage 5): a run with several people on its tasks, or system work, has no one
    // person, so the limit is not widened by records core's person owns. No role: a `linked` decision is never an
    // owner's or admin's.
    const userId = callerPersonId(caller);
    return { viewer: { companyId, userId, agentId: caller.agentId, role: null, runId: caller.runId, linkedCompanyIds: decision.companyIds } };
  };
  const handle = async ({ producer, companyId, requestId, payload, reply: send }: ProducerRequest) => {
    // Timing logs (PAR-10212): one line when the request arrives and one when it ends, each with elapsed ms, so a slow
    // save (project lookup, folder ensure, upload) can be told from a hung one in the journal. Ids, sizes and steps only:
    // never the file name, its bytes or the signed link.
    const startedAt = now();
    const finish = (outcome: string, extra: Record<string, unknown> = {}) =>
      ctx.logger.info("Drive save finished", { requestId, producer, companyId, outcome, elapsedMs: now() - startedAt, ...extra });
    const reply = (name: string, _companyId: string, body: Record<string, unknown>) => {
      const { requestId: _ignored, ...rest } = body;
      return send(name, rest);
    };
    const { kind, name, mimeType, contentBase64, publicUrl, sha256, subfolder, clientKind, clientRef } = payload;
    const ownWork = payload.ownWork === true;
    const workProjectId = str(payload.projectId)?.trim() || undefined;
    ctx.logger.info("Drive save request received", {
      requestId,
      producer,
      companyId,
      kind: str(kind),
      subfolder: str(subfolder),
      mimeType: str(mimeType),
      mode: typeof payload.r2Url === "string" && payload.r2Url ? "r2" : contentBase64 ? "bytes" : publicUrl ? "public_url" : "none",
      base64Length: typeof contentBase64 === "string" ? contentBase64.length : undefined,
    });

    try {
      // Never mix clients (PAR-8128): the own folder is only for a producer that says the work is ours. A save that
      // names no client, no project and no ownWork lost its client somewhere, so it is refused, not filed as ours.
      if (!workProjectId && !ownWork && !(str(clientKind) && str(clientRef))) {
        await reply(DRIVE_EVENTS.failed, companyId, { requestId, reason: "no_client", hint: "The save named no client and was not marked as the company's own work (ownWork), so it was not filed anywhere." });
        finish("no_client");
        return;
      }
      const limit = await actingLimit(companyId, payload.actingCaller);
      if ("refused" in limit) {
        await reply(DRIVE_EVENTS.failed, companyId, { requestId, reason: "access_refused", hint: `Access refused: the person this save works for may not save here (${limit.refused}).` });
        finish("access_refused");
        return;
      }
      const resolveStartedAt = now();
      const resolved = await deps.resolveProject(ctx, companyId, { kind: str(kind), clientKind: str(clientKind), clientRef: str(clientRef), ...(ownWork ? { ownWork } : {}), ...(workProjectId ? { projectId: workProjectId } : {}) });
      // A limited person reaches only his companies' projects; any other (a client of another person, our own work)
      // gets the unknown-project answer below, so the reply does not tell it exists.
      const projectId = resolved && limit.viewer ? await requireProject(ctx, limit.viewer, resolved).then(() => resolved, () => null) : resolved;
      if (!projectId) {
        const hint = workProjectId
          ? "This work's project is not linked to a client in the CRM and is not the company's own Drive project. Link it (client projects) and retry."
          : clientRef
            ? "No project is linked to this client in the CRM. Link one (client projects) and retry."
            : "No project is set for the company's own Drive folder. Set drive.ownProjectId in the CRM settings.";
        await reply(DRIVE_EVENTS.failed, companyId, { requestId, reason: "no_project", hint });
        finish("no_project", { resolveProjectMs: now() - resolveStartedAt });
        return;
      }
      const resolveProjectMs = now() - resolveStartedAt;
      const input: Parameters<typeof saveDriveFile>[2] = {
        companyId,
        projectId,
        fileKind: str(kind) || "ops",
        name: str(name) || "",
        mimeType: str(mimeType) || "",
      };
      if (contentBase64) input.contentBase64 = contentBase64 as string;
      if (publicUrl) input.publicUrl = publicUrl as string;
      if (sha256) input.sha256 = sha256 as string;
      if (subfolder) input.subfolder = subfolder as string;
      // A large file (PAR-8125): a signed R2 link, checked against R2 hosts in saveDriveFile. Progress goes back to the
      // producer after each chunk, so its wait restarts while the transfer keeps moving.
      if (typeof payload.r2Url === "string" && payload.r2Url) {
        input.r2Url = payload.r2Url;
        if (typeof payload.size === "number") input.size = payload.size;
        input.onProgress = async (bytesDone, bytesTotal) => {
          await reply(DRIVE_EVENTS.progress, companyId, { requestId, bytesDone, bytesTotal }).catch(() => undefined);
        };
      }

      // A system viewer: the producer already checked its own user; the CRM writes on the company's behalf.
      const saveStartedAt = now();
      const result = await deps.save(ctx, { companyId, userId: null, agentId: null, role: null }, input);
      const saveMs = now() - saveStartedAt;
      if (result.status === "saved") {
        await reply(DRIVE_EVENTS.saved, companyId, { requestId, driveFileId: result.driveFileId, url: result.url });
      } else {
        await reply(DRIVE_EVENTS.failed, companyId, { requestId, reason: result.status, hint: result.hint });
      }
      finish(result.status, { projectId, resolveProjectMs, saveMs });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.info("Drive save event handler failed", { requestId, producer, error: message, elapsedMs: now() - startedAt });
      await reply(DRIVE_EVENTS.failed, companyId, { requestId, reason: "handler_error", hint: message }).catch(() => undefined);
    }
  };

  registerProducerRoute(ctx, DRIVE_EVENTS.saveRequested, handle, producers);
}
