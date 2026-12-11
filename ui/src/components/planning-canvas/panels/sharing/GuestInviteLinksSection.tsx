import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Headphones, Link2, Loader2, Trash2 } from "lucide-react";
import type {
  PlanningCanvasInviteLinkCreated,
  PlanningCanvasPartnerAccess,
} from "@paperclipai/shared";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";

interface GuestInviteLinksSectionProps {
  companyId: string;
  boardId: string;
  onToast: (title: string, tone: "success" | "error") => void;
}

const EXPIRY_OPTIONS = [
  { value: "24", label: "Expires in 24 hours" },
  { value: "168", label: "Expires in 7 days" },
  { value: "720", label: "Expires in 30 days" },
  { value: "never", label: "No expiry (until revoked)" },
] as const;

export function GuestInviteLinksSection({ companyId, boardId, onToast }: GuestInviteLinksSectionProps) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("Client session");
  const [access, setAccess] = useState<PlanningCanvasPartnerAccess>("edit");
  const [allowVoice, setAllowVoice] = useState(true);
  const [expiry, setExpiry] = useState<string>("168");
  const [created, setCreated] = useState<PlanningCanvasInviteLinkCreated | null>(null);
  const [copied, setCopied] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: queryKeys.planningCanvases.inviteLinks(companyId, boardId),
    queryFn: () => planningCanvasesApi.listInviteLinks(companyId, boardId),
  });

  const activeLinks = (data?.links ?? []).filter((l) => !l.revokedAt);

  const createMutation = useMutation({
    mutationFn: () =>
      planningCanvasesApi.createInviteLink(companyId, boardId, {
        label: label.trim() || "Client session",
        access,
        allowVoice,
        expiresInHours: expiry === "never" ? null : Number(expiry),
      }),
    onSuccess: async (res) => {
      setCreated(res);
      setCopied(false);
      await queryClient.invalidateQueries({ queryKey: queryKeys.planningCanvases.inviteLinks(companyId, boardId) });
      const fullUrl = `${window.location.origin}${res.joinPath}`;
      try {
        await navigator.clipboard.writeText(fullUrl);
        setCopied(true);
        onToast("Guest invite link created & copied", "success");
      } catch {
        onToast("Guest invite link created", "success");
      }
    },
    onError: (err) => onToast(err instanceof Error ? err.message : "Could not create invite link", "error"),
  });

  const revokeMutation = useMutation({
    mutationFn: (linkId: string) => planningCanvasesApi.revokeInviteLink(companyId, boardId, linkId),
    onSuccess: async (_res, linkId) => {
      if (created?.id === linkId) setCreated(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.planningCanvases.inviteLinks(companyId, boardId) });
      onToast("Guest invite link revoked", "success");
    },
    onError: (err) => onToast(err instanceof Error ? err.message : "Could not revoke invite link", "error"),
  });

  const fullCreatedUrl = created ? `${window.location.origin}${created.joinPath}` : null;

  return (
    <div className="space-y-2.5 border-t border-border pt-3" data-testid="planning-canvas-guest-invites">
      <div className="flex items-center gap-1.5">
        <Link2 className="size-3.5 text-primary" />
        <h3 className="text-xs font-semibold text-foreground">External client / guest invite links</h3>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Anyone with a link enters their name and email to join live on this board. Internal cards, board chat, and org data stay hidden.
      </p>

      <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Session label (e.g. Discovery call)"
            className="col-span-2 h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
          />
          <NativeSelect
            aria-label="Guest access level"
            value={access}
            onChange={(e) => setAccess(e.target.value as PlanningCanvasPartnerAccess)}
          >
            <option value="edit">Can edit</option>
            <option value="comment">Can comment</option>
            <option value="view">View only</option>
          </NativeSelect>
          <NativeSelect
            aria-label="Invite expiry"
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
          >
            {EXPIRY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </NativeSelect>
        </div>

        <div className="flex items-center justify-between gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
            <input
              type="checkbox"
              checked={allowVoice}
              onChange={(e) => setAllowVoice(e.target.checked)}
              className="rounded border-border"
            />
            <Headphones className="size-3.5 text-emerald-500" />
            Allow voice huddle
          </label>
          <Button
            type="button"
            size="xs"
            disabled={createMutation.isPending}
            onClick={() => createMutation.mutate()}
          >
            {createMutation.isPending ? <Loader2 className="size-3 animate-spin" /> : "Create invite link"}
          </Button>
        </div>
      </div>

      {fullCreatedUrl ? (
        <div className="space-y-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2.5">
          <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
            Share this link now — for security, the token is only shown once:
          </p>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              readOnly
              value={fullCreatedUrl}
              className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 font-mono text-[11px] text-foreground"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => {
                void navigator.clipboard.writeText(fullCreatedUrl).then(() => {
                  setCopied(true);
                  onToast("Invite link copied", "success");
                });
              }}
            >
              {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
            </Button>
          </div>
        </div>
      ) : null}

      {isLoading ? (
        <p className="text-xs text-muted-foreground">Loading active links…</p>
      ) : activeLinks.length > 0 ? (
        <div className="space-y-1.5">
          {activeLinks.map((link) => (
            <div
              key={link.id}
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-foreground">{link.label}</div>
                <div className="text-[11px] text-muted-foreground">
                  {link.access} · {link.allowVoice ? "Voice on" : "Voice off"}
                  {link.expiresAt ? ` · Expires ${new Date(link.expiresAt).toLocaleDateString()}` : " · No expiry"}
                </div>
              </div>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="shrink-0 text-destructive hover:text-destructive"
                disabled={revokeMutation.isPending}
                title="Revoke link and disconnect guests"
                aria-label="Revoke invite link"
                onClick={() => revokeMutation.mutate(link.id)}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
