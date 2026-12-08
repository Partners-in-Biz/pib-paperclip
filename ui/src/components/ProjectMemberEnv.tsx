import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EnvBinding, Project, UserSecretDefinition } from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { secretsApi } from "@/api/secrets";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { EnvironmentVariablesEditor } from "./environment-variables-editor";

const MY_ENV_HINT =
  "This env applies to your own runs only. A key that is also set for the project keeps the project value. Use a personal secret for anything private.";

/** The key a 422 names, from the structured details first and the message second. */
function refusedKey(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 422) return null;
  const details = (error.body as { details?: { key?: unknown } } | null)?.details;
  if (typeof details?.key === "string") return details.key;
  return /^My env may not set (\S+):/.exec(error.message)?.[1] ?? null;
}

const memberEnvKey = (projectId: string) => ["projects", "member-env", projectId] as const;

/**
 * A restricted member's own private env on a project (PAR-17397 stage 10, F21). Reads and writes
 * `member-env`; the personal-secret picker reads `me/user-secrets`. It never reads the company
 * secrets, the definitions admin route or environments.
 */
export function ProjectMemberEnv({ project }: { project: Project }) {
  const client = useQueryClient();
  const [keyErrors, setKeyErrors] = useState<Record<string, string>>({});
  const envQuery = useQuery({
    queryKey: memberEnvKey(project.id),
    queryFn: () => projectsApi.memberEnv(project.id),
  });
  const { data: mine = [] } = useQuery({
    queryKey: queryKeys.secrets.myUserSecrets(project.companyId),
    queryFn: () => secretsApi.listMyUserSecrets(project.companyId),
  });
  const definitions = useMemo<UserSecretDefinition[]>(
    () => mine.map((entry) => entry.definition).filter((definition) => definition.status === "active"),
    [mine],
  );
  const save = useMutation({
    mutationFn: (bindings: Record<string, EnvBinding>) => projectsApi.setMemberEnv(project.id, bindings),
    onMutate: () => setKeyErrors({}),
    onSuccess: (saved) => client.setQueryData(memberEnvKey(project.id), saved),
    onError: (error) => {
      const key = refusedKey(error);
      if (key) setKeyErrors({ [key]: error.message });
    },
  });
  const shownError = save.status === "error" && !refusedKey(save.error) ? describeError(save.error).body : null;

  return (
    <div className="min-w-0 space-y-2" data-testid="my-env">
      {envQuery.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading your env</p>
      ) : (
        <EnvironmentVariablesEditor
          memberMode
          footerHint={null}
          value={(envQuery.data?.bindings ?? {}) as Record<string, EnvBinding>}
          secrets={[]}
          userSecretDefinitions={definitions}
          keyErrors={keyErrors}
          onCreateSecret={() => Promise.reject(new Error("Company secrets are not available in My env"))}
          onChange={(env) => save.mutate(env ?? {})}
        />
      )}
      {shownError ? <p role="alert" className="text-sm text-destructive">{shownError}</p> : null}
      <p className="text-(length:--text-micro) text-muted-foreground">{MY_ENV_HINT}</p>
    </div>
  );
}
