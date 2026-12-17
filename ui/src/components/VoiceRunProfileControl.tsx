import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { describeError } from "@/api/errors";
import { pluginsApi, type VoiceRunProfileValue } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export const VOICE_PLUGIN_KEY = "partnersinbiz.voice";

const OPTIONS: Array<{ value: VoiceRunProfileValue; label: string }> = [
  { value: "off", label: "Off" },
  { value: "profile", label: "Profile" },
  { value: "profile_and_warm", label: "Profile and warm" },
];

function labelFor(value: VoiceRunProfileValue | null | undefined): string {
  return OPTIONS.find((option) => option.value === value)?.label ?? "Not set";
}

/**
 * Board-only control for the company `voiceRunProfile` setting. Renders nothing
 * unless the instance flag `enableVoiceRunProfile` is on and the viewer is a
 * board member; no voice-run-profile request fires otherwise. The server stays
 * authoritative (board route, company access).
 */
export function VoiceRunProfileControl({ pluginId, companyId }: { pluginId: string; companyId: string }) {
  const queryClient = useQueryClient();

  const experimental = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const flagOn = experimental.data?.enableVoiceRunProfile === true;

  const boardAccess = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    staleTime: 30_000,
  });
  const access = boardAccess.data;
  const isBoard = Boolean(
    access &&
      (access.source === "local_implicit" ||
        access.isInstanceAdmin ||
        access.memberships?.some((m) => m.companyId === companyId && m.status === "active") ||
        access.companyIds?.includes(companyId)),
  );

  const visible = flagOn && isBoard;
  const key = queryKeys.plugins.voiceRunProfile(pluginId, companyId);
  const stateQuery = useQuery({
    queryKey: key,
    queryFn: () => pluginsApi.getVoiceRunProfile(pluginId, companyId),
    enabled: visible,
  });

  const save = useMutation({
    mutationFn: (value: VoiceRunProfileValue | null) =>
      value === null
        ? pluginsApi.clearVoiceRunProfile(pluginId, companyId)
        : pluginsApi.setVoiceRunProfile(pluginId, companyId, value),
    // The write response has no `effective`; refetch so both fields come from the server.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });

  if (!visible) return null;

  const state = stateQuery.data;
  const busy = save.isPending;
  const errorText = save.error
    ? describeError(save.error).body
    : stateQuery.error
      ? describeError(stateQuery.error).body
      : null;

  return (
    <div className="space-y-3 rounded-md border border-border/70 bg-background px-4 py-4" data-testid="voice-run-profile">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">Voice run profile</h3>
        <p className="max-w-3xl text-sm leading-5 text-muted-foreground">
          Controls whether voice runs use a profile, and whether the profile is also kept warm.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">Stored</span>
        <Badge variant="outline" data-testid="voice-run-profile-stored">
          {state ? labelFor(state.value) : "…"}
        </Badge>
        <span className="text-muted-foreground">Effective</span>
        <Badge variant="secondary" data-testid="voice-run-profile-effective">
          {state ? labelFor(state.effective) : "…"}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {OPTIONS.map((option) => (
          <Button
            key={option.value}
            size="sm"
            variant={state?.value === option.value ? "default" : "outline"}
            disabled={busy}
            onClick={() => save.mutate(option.value)}
          >
            {option.label}
          </Button>
        ))}
        <Button size="sm" variant="ghost" disabled={busy || state?.value == null} onClick={() => save.mutate(null)}>
          Clear
        </Button>
      </div>
      {errorText ? (
        <p role="alert" className="text-sm text-destructive">
          {errorText}
        </p>
      ) : null}
    </div>
  );
}
