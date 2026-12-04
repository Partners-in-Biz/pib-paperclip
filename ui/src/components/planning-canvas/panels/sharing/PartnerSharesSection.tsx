import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PLANNING_CANVAS_PARTNER_ACCESS, type PlanningCanvasPartnerAccess, type PlanningCanvasPartnerShare } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";

const SELECT_CLASS = "h-8 min-w-0 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring";

export const PARTNER_ACCESS_LABEL: Record<PlanningCanvasPartnerAccess, string> = { view: "View", comment: "Comment", edit: "Edit" };

/** Plain-language copy for a refused partner-share call (owner only, no active link). */
export function partnerShareErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 403) return "Only the owner can share with partners";
    if (e.status === 422) return "No active partner link";
  }
  return e instanceof Error ? e.message : "The change was refused.";
}

/** "Share directly with a partner org": the owner picks a linked partner and an access level (M5c, PAR-16425). */
export function PartnerSharesSection({ companyId, boardId, onError }: { companyId: string; boardId: string; onError: (message: string) => void }) {
  const queryClient = useQueryClient();
  const key = queryKeys.planningCanvases.partnerShares(companyId, boardId);
  const { data, isLoading, error } = useQuery({ queryKey: key, queryFn: () => planningCanvasesApi.partnerShares(companyId, boardId), retry: false });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const fail = (e: unknown) => onError(partnerShareErrorMessage(e));
  const grant = useMutation({
    mutationFn: (v: { partnerCompanyId: string; access: PlanningCanvasPartnerAccess }) =>
      planningCanvasesApi.setPartnerShare(companyId, boardId, v.partnerCompanyId, v.access),
    onSuccess: refresh,
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: (partnerCompanyId: string) => planningCanvasesApi.removePartnerShare(companyId, boardId, partnerCompanyId),
    onSuccess: refresh,
    onError: fail,
  });
  return (
    <PartnerSharesView
      shares={data?.shares ?? []}
      candidates={data?.candidates ?? []}
      loaded={Boolean(data)}
      loading={isLoading}
      errorMessage={error ? partnerShareErrorMessage(error) : null}
      busy={grant.isPending || remove.isPending}
      onShare={(partnerCompanyId, access) => grant.mutate({ partnerCompanyId, access })}
      onRemove={(partnerCompanyId) => remove.mutate(partnerCompanyId)}
    />
  );
}

/** The section without data loading (rendered by tests and the UI evidence harness). */
export function PartnerSharesView({
  shares,
  candidates,
  loaded,
  loading,
  errorMessage,
  busy,
  onShare,
  onRemove,
}: {
  shares: PlanningCanvasPartnerShare[];
  candidates: Array<{ companyId: string; name: string }>;
  loaded: boolean;
  loading: boolean;
  errorMessage: string | null;
  busy: boolean;
  onShare: (partnerCompanyId: string, access: PlanningCanvasPartnerAccess) => void;
  onRemove: (partnerCompanyId: string) => void;
}) {
  const [pick, setPick] = useState("");
  const [access, setAccess] = useState<PlanningCanvasPartnerAccess>("view");
  // A revoked share stays in the list the API returns, but grants nothing: hide it and let the partner be picked again.
  const live = shares.filter((s) => s.status !== "revoked");
  const shared = new Set(live.map((s) => s.partnerCompanyId));
  const open = candidates.filter((c) => !shared.has(c.companyId));
  return (
    <section aria-label="Partner sharing" className="flex flex-col gap-1.5" data-testid="planning-canvas-partner-shares">
      <h3 className="text-xs font-semibold text-foreground">Share directly with a partner org</h3>
      {loading ? <p className="text-xs text-muted-foreground">Loading…</p> : null}
      {errorMessage ? <p role="alert" className="text-xs text-destructive">{errorMessage}</p> : null}
      {loaded && live.length === 0 && open.length === 0 ? (
        <p className="text-xs text-muted-foreground">No linked partners yet. Link a partner company to share this board with it.</p>
      ) : null}
      <ul className="flex flex-col gap-1">
        {live.map((share) => (
          <li
            key={share.id}
            data-testid={share.linkActive ? "planning-canvas-partner-share" : "planning-canvas-partner-share-inactive"}
            className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5"
          >
            <span className="flex min-w-0 items-baseline gap-1.5 text-xs text-foreground">
              <span className="min-w-0 truncate">{share.partnerCompanyName ?? "Partner company"}</span>
              <span className="shrink-0 text-muted-foreground">· {PARTNER_ACCESS_LABEL[share.access]}</span>
              {share.linkActive ? null : <span className="shrink-0 text-muted-foreground">· Link inactive</span>}
            </span>
            <Button type="button" size="xs" variant="outline" disabled={busy} aria-label={`Remove ${share.partnerCompanyName ?? "partner"}`} onClick={() => onRemove(share.partnerCompanyId)}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
      {open.length > 0 ? (
        <div className="flex items-center gap-1.5">
          <select className={SELECT_CLASS} aria-label="Partner organization" value={pick} disabled={busy} onChange={(e) => setPick(e.target.value)}>
            <option value="">Choose a partner…</option>
            {open.map((c) => (
              <option key={c.companyId} value={c.companyId}>{c.name}</option>
            ))}
          </select>
          <select className={SELECT_CLASS} aria-label="Partner access level" value={access} disabled={busy} onChange={(e) => setAccess(e.target.value as PlanningCanvasPartnerAccess)}>
            {PLANNING_CANVAS_PARTNER_ACCESS.map((level) => (
              <option key={level} value={level}>{PARTNER_ACCESS_LABEL[level]}</option>
            ))}
          </select>
          <Button
            type="button"
            size="xs"
            disabled={busy || !pick}
            onClick={() => {
              onShare(pick, access);
              setPick("");
            }}
          >
            Share
          </Button>
        </div>
      ) : null}
    </section>
  );
}
