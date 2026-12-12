import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { projectMemberEnv, userSecretDefinitions } from "@paperclipai/db";
import { envBindingSchema } from "@paperclipai/shared";
import { isAdapterProviderInheritedEnvKey, isServerSecretEnvKey } from "@paperclipai/adapter-utils/server-utils";
import { unprocessable } from "../errors.js";
import { FORBIDDEN_ENV_BINDING_KEYS, MANAGED_GITHUB_TOKEN_KEYS } from "./heartbeat/run-preparation.js";
import { ownProjectConfigReleaseOn } from "./member-restriction/own-project-config.js";
import { secretService } from "./secrets.js";

/**
 * PAR-17397 plan 4.5 / 5.5 (PAR-17410, stage 6): one person's private env on one
 * project ("My env"). Read and written only by that person through
 * `GET`/`PUT /api/projects/:id/member-env`; stage 7 applies it to runs that work
 * for him. The shared project `env` is never read or written here.
 */

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Declarations of his `user_secret_ref` bindings live under this config path prefix (F28). */
export const memberEnvPathPrefix = (userId: string) => `memberEnv.${userId}`;

/**
 * Why `key` may not be in a member env, or null when it may. Names are matched
 * trimmed and upper-cased; the stored key is as typed.
 */
export function memberEnvKeyRefusal(key: string): string | null {
  if (!ENV_KEY_RE.test(key)) return "not a valid environment variable name";
  const name = key.trim().toUpperCase();
  if (isServerSecretEnvKey(name)) return "a server secret name";
  if (FORBIDDEN_ENV_BINDING_KEYS.has(name) || MANAGED_GITHUB_TOKEN_KEYS.has(name)) return "set by Paperclip for each run";
  if (isAdapterProviderInheritedEnvKey(name)) return "an agent provider credential or address";
  return null;
}

/** His env as a run applies it: bindings and where their declarations live. */
export type MemberEnvForRun = { pathPrefix: string; env: Record<string, unknown> };

/**
 * PAR-17411 (stage 7, plan 4.5, 5.5): the My env of the person a run works for
 * on its project, or null. Reads that person's row only; null with no project,
 * no person or the release switch off. The restriction is not re-read: a row
 * keeps applying to his runs after his restriction is lifted (plan section 10).
 * A stored row is filtered again here as the route would refuse it (a company
 * `secret_ref`, a refused key, an invalid binding), so a row written around the
 * route reaches no run.
 */
export async function memberEnvForRun(
  db: Db,
  input: { companyId: string; projectId: string | null | undefined; personId: string | null | undefined },
): Promise<MemberEnvForRun | null> {
  if (!input.projectId || !input.personId?.trim() || !ownProjectConfigReleaseOn()) return null;
  const [row] = await db.select({ env: projectMemberEnv.env }).from(projectMemberEnv)
    .where(and(
      eq(projectMemberEnv.companyId, input.companyId),
      eq(projectMemberEnv.projectId, input.projectId),
      eq(projectMemberEnv.userId, input.personId),
    ));
  const env = Object.fromEntries(Object.entries(row?.env ?? {}).filter(([key, raw]) => {
    if (memberEnvKeyRefusal(key)) return false;
    const parsed = envBindingSchema.safeParse(raw);
    return parsed.success && (typeof parsed.data === "string" || parsed.data.type !== "secret_ref");
  }));
  return Object.keys(env).length > 0 ? { pathPrefix: memberEnvPathPrefix(input.personId), env } : null;
}

const refuse = (key: string, reason: string) =>
  unprocessable(`My env may not set ${key}: ${reason}`, { code: "member_env_key_refused", key });

export function projectMemberEnvService(db: Db) {
  const secrets = secretService(db);

  /** His bindings on the project; `{}` when he has none. Never another person's row. */
  async function read(projectId: string, userId: string): Promise<Record<string, unknown>> {
    const [row] = await db.select({ env: projectMemberEnv.env }).from(projectMemberEnv)
      .where(and(eq(projectMemberEnv.projectId, projectId), eq(projectMemberEnv.userId, userId)));
    return row?.env ?? {};
  }

  /**
   * Validates every binding (4.5), then replaces his row in one upsert with the
   * `user_secret_ref` declarations under his own prefix, in one transaction.
   * Allowed: `plain`, a legacy string (stored as `plain`), and a
   * `user_secret_ref` naming an active personal secret definition.
   */
  async function replace(
    input: { companyId: string; projectId: string; userId: string; bindings: Record<string, unknown> },
    opts: { strictMode: boolean },
  ): Promise<Record<string, unknown>> {
    for (const [key, raw] of Object.entries(input.bindings)) {
      const reason = memberEnvKeyRefusal(key);
      if (reason) throw refuse(key, reason);
      const parsed = envBindingSchema.safeParse(raw);
      if (!parsed.success) throw refuse(key, "not a valid binding");
      const binding = parsed.data;
      if (typeof binding === "string" || binding.type === "plain") continue;
      if (binding.type === "secret_ref") throw refuse(key, "company secrets are not allowed");
      const [definition] = await db.select({ id: userSecretDefinitions.id }).from(userSecretDefinitions)
        .where(and(
          eq(userSecretDefinitions.companyId, input.companyId),
          eq(userSecretDefinitions.key, binding.key),
          eq(userSecretDefinitions.status, "active"),
          isNull(userSecretDefinitions.deletedAt),
        ));
      if (!definition) throw refuse(key, `"${binding.key}" is not an active personal secret`);
    }
    const env = await secrets.normalizeEnvBindingsForPersistence(input.companyId, input.bindings, {
      strictMode: opts.strictMode,
      fieldPath: "bindings",
    }) as Record<string, unknown>;
    await db.transaction(async (tx) => {
      // The upsert takes his row (or its unique slot) first, so two writes of his run one after the other.
      await tx.insert(projectMemberEnv)
        .values({ companyId: input.companyId, projectId: input.projectId, userId: input.userId, env })
        .onConflictDoUpdate({ target: [projectMemberEnv.projectId, projectMemberEnv.userId], set: { env, updatedAt: new Date() } });
      await secrets.syncEnvBindingsForTarget(
        input.companyId,
        { targetType: "project", targetId: input.projectId, pathPrefix: memberEnvPathPrefix(input.userId) },
        env,
        { db: tx },
      );
    });
    return env;
  }

  return { read, replace };
}
