import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PROJECT_PARTNER_SHARE_ROLES, type ProjectPartnerShareRole, type ProjectPartnerSharesOverview } from "@paperclipai/shared";
import { partnerSharesApi } from "@/api/partnerShares";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";

const ROLE_LABEL: Record<ProjectPartnerShareRole, string> = { viewer: "Viewer", collaborator: "Collaborator" };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The line shown before sharing: what is already marked shared and becomes visible (plan 5.7). */
export function markedSharedLine({ tasks, comments }: ProjectPartnerSharesOverview["markedShared"]): string {
  const verb = tasks + comments === 1 ? "is" : "are";
  return `${plural(tasks, "task", "tasks")} and ${plural(comments, "comment", "comments")} ${verb} already marked shared and will become visible.`;
}

/** Whether the header offers the button: only a loaded overview (the server answers 404 to anyone else). */
export function canShowPartnerShare(overview: ProjectPartnerSharesOverview | undefined): boolean {
  return overview !== undefined;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  projectId: string;
  projectName: string;
  onToast: (title: string, tone: "success" | "error") => void;
}

export function PartnerShareDialog(props: Props) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="max-w-lg" data-testid="partner-share-dialog">
        <PartnerShareBody {...props} />
      </DialogContent>
    </Dialog>
  );
}

/** The dialog's content, split out so it renders without the portal in tests. */
export function PartnerShareBody({ onOpenChange, companyId, projectId, projectName, onToast }: Props) {
  const queryClient = useQueryClient();
  const key = queryKeys.projects.partnerShares(companyId, projectId);
  const { data } = useQuery({ queryKey: key, queryFn: () => partnerSharesApi.overview(companyId, projectId), retry: false });
  const [partnerId, setPartnerId] = useState("");
  const [role, setRole] = useState<ProjectPartnerShareRole>("viewer");
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const fail = (e: unknown) => onToast(e instanceof Error ? e.message : "The change was refused.", "error");

  const invite = useMutation({
    mutationFn: () => partnerSharesApi.invite(companyId, projectId, { partnerCompanyId: partnerId, role }),
    onSuccess: async () => { setPartnerId(""); await refresh(); onToast("Share invitation sent", "success"); },
    onError: fail,
  });
  const setShareRole = useMutation({
    mutationFn: (v: { id: string; role: ProjectPartnerShareRole }) => partnerSharesApi.setRole(companyId, projectId, v.id, v.role),
    onSuccess: async () => { await refresh(); onToast("Role updated", "success"); },
    onError: fail,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => partnerSharesApi.revoke(companyId, projectId, id),
    onSuccess: async () => { await refresh(); onToast("Share revoked", "success"); },
    onError: fail,
  });

  const shares = (data?.shares ?? []).filter((s) => s.status !== "revoked");
  const candidates = data?.candidates ?? [];
  const busy = invite.isPending || setShareRole.isPending || revoke.isPending;

  return (
    <>
      <DialogHeader>
        <DialogTitle className="min-w-0 break-words">Share “{projectName}” with a partner</DialogTitle>
        <DialogDescription>Pick a linked partner company and what they can do in this project.</DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-foreground">
            Partner
            <NativeSelect aria-label="Partner" value={partnerId} disabled={busy || candidates.length === 0} onChange={(e) => setPartnerId(e.target.value)}>
              <option value="">{candidates.length === 0 ? "No linked partner available" : "Choose a partner…"}</option>
              {candidates.map((c) => (<option key={c.companyId} value={c.companyId}>{c.name}</option>))}
            </NativeSelect>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-foreground">
            Role
            <NativeSelect aria-label="Role" value={role} disabled={busy} onChange={(e) => setRole(e.target.value as ProjectPartnerShareRole)}>
              {PROJECT_PARTNER_SHARE_ROLES.map((r) => (<option key={r} value={r}>{ROLE_LABEL[r]}</option>))}
            </NativeSelect>
          </label>
        </div>
        {data ? <p data-testid="partner-share-marked" className="text-xs text-muted-foreground">{markedSharedLine(data.markedShared)}</p> : null}
        <div className="flex justify-end">
          <Button type="button" size="sm" disabled={busy || !partnerId} onClick={() => invite.mutate()}>Share</Button>
        </div>

        <h3 className="text-xs font-medium text-foreground">Shared with</h3>
        {shares.length === 0 ? (
          <p data-testid="partner-share-empty" className="text-xs text-muted-foreground">This project is not shared with any partner yet.</p>
        ) : (
          <ul data-testid="partner-share-list" className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
            {shares.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2 text-sm">
                <span className="min-w-0 basis-full break-words font-medium text-foreground sm:flex-1 sm:basis-0">
                  {s.partnerCompanyName ?? "Partner"}
                  <span className="block whitespace-nowrap text-xs font-normal text-muted-foreground">
                    {s.status === "pending" ? "Invited" : "Active"}{s.linkActive ? "" : " · link ended"}
                  </span>
                </span>
                <NativeSelect
                  aria-label={`Role for ${s.partnerCompanyName ?? "partner"}`}
                  className="w-auto shrink-0"
                  value={s.role}
                  disabled={busy}
                  onChange={(e) => setShareRole.mutate({ id: s.id, role: e.target.value as ProjectPartnerShareRole })}
                >
                  {PROJECT_PARTNER_SHARE_ROLES.map((r) => (<option key={r} value={r}>{ROLE_LABEL[r]}</option>))}
                </NativeSelect>
                <Button type="button" size="sm" variant="outline" className="shrink-0" disabled={busy} aria-label={`Revoke ${s.partnerCompanyName ?? "partner"}`} onClick={() => revoke.mutate(s.id)}>Revoke</Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <DialogFooter>
        <Button type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
      </DialogFooter>
    </>
  );
}
