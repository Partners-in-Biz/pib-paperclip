import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  CheckCircle2,
  Download,
  Film,
  Link2,
  Loader2,
  Play,
  Plus,
  StopCircle,
  UserCheck,
  UserPlus,
  Users,
} from "lucide-react";
import type {
  PlanningCanvasSession,
  PlanningCanvasSessionAttendee,
} from "@paperclipai/shared";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { pluginsApi } from "@/api/plugins";
import {
  buildSessionCrmActivityBody,
  matchGuestToCrm,
  suggestCompanyNameFromDomain,
  type CrmCompanyOption,
  type CrmContactOption,
  type CrmLinkOption,
} from "@/components/planning-canvas/sessions/crm-matching";
import { formatRecordingDuration } from "@/components/planning-canvas/voice/useCanvasRecorder";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";

interface CanvasSessionsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  boardId: string;
  boardTitle: string;
  onToast: (title: string, tone: "success" | "error") => void;
}

interface CrmDataState {
  pluginId: string | null;
  contacts: CrmContactOption[];
  companies: CrmCompanyOption[];
  links: CrmLinkOption[];
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function extractCrmId(result: unknown, nestedKey?: string): string | null {
  if (!result || typeof result !== "object") return null;
  const obj = result as Record<string, unknown>;
  if (typeof obj.id === "string" && obj.id) return obj.id;
  if (nestedKey && obj[nestedKey] && typeof obj[nestedKey] === "object") {
    const nested = obj[nestedKey] as Record<string, unknown>;
    if (typeof nested.id === "string" && nested.id) return nested.id;
  }
  return null;
}

function GuestAttendeeRow({
  companyId,
  boardId,
  boardTitle,
  session,
  attendee,
  crm,
  onLinked,
  onToast,
}: {
  companyId: string;
  boardId: string;
  boardTitle: string;
  session: PlanningCanvasSession;
  attendee: PlanningCanvasSessionAttendee;
  crm: CrmDataState;
  onLinked: () => Promise<void>;
  onToast: (title: string, tone: "success" | "error") => void;
}) {
  const suggestion = useMemo(
    () => matchGuestToCrm(attendee.guestEmail, crm.contacts, crm.companies, crm.links),
    [attendee.guestEmail, crm.contacts, crm.companies, crm.links],
  );

  const [editing, setEditing] = useState(!attendee.crmContactId && !attendee.crmCompanyId);
  const [contactId, setContactId] = useState<string>(attendee.crmContactId ?? suggestion.suggestedContact?.id ?? "");
  const [companyRecId, setCompanyRecId] = useState<string>(attendee.crmCompanyId ?? suggestion.suggestedCompany?.id ?? "");
  const [newCompanyName, setNewCompanyName] = useState<string>(
    suggestion.businessDomain ? suggestCompanyNameFromDomain(suggestion.businessDomain) : "",
  );
  const [logToTimeline, setLogToTimeline] = useState(true);
  const [busy, setBusy] = useState(false);

  const alreadyLinked = Boolean(attendee.crmContactId || attendee.crmCompanyId);

  async function saveLink(opts?: { createContact?: boolean; createCompany?: boolean }) {
    if (!crm.pluginId) {
      onToast("CRM plugin is not enabled for this workspace", "error");
      return;
    }
    setBusy(true);
    try {
      let resolvedContactId = contactId || null;
      let resolvedContactName = crm.contacts.find((c) => c.id === resolvedContactId)?.name ?? attendee.guestName ?? null;
      let resolvedCompanyId = companyRecId || null;
      let resolvedCompanyName = crm.companies.find((c) => c.id === resolvedCompanyId)?.name ?? null;

      if (opts?.createContact && attendee.guestName) {
        const res = await pluginsApi.bridgePerformAction(
          crm.pluginId,
          "crm.create-contact",
          {
            name: attendee.guestName,
            emails: attendee.guestEmail ? [attendee.guestEmail] : [],
          },
          companyId,
        );
        const createdId = extractCrmId(res.data, "contact");
        if (!createdId) throw new Error("CRM did not return a contact ID");
        resolvedContactId = createdId;
        resolvedContactName = attendee.guestName;
        setContactId(createdId);
      }

      if (opts?.createCompany) {
        const nameToUse = newCompanyName.trim() || (suggestion.businessDomain ? suggestCompanyNameFromDomain(suggestion.businessDomain) : "");
        if (!nameToUse) throw new Error("Enter a company name first");
        const res = await pluginsApi.bridgePerformAction(
          crm.pluginId,
          "crm.create-company",
          {
            name: nameToUse,
            ...(suggestion.businessDomain ? { domain: suggestion.businessDomain } : {}),
          },
          companyId,
        );
        const createdId = extractCrmId(res.data, "account") ?? extractCrmId(res.data, "company");
        if (!createdId) throw new Error("CRM did not return a company ID");
        resolvedCompanyId = createdId;
        resolvedCompanyName = nameToUse;
        setCompanyRecId(createdId);
      }

      if (resolvedContactId && resolvedCompanyId) {
        await pluginsApi
          .bridgePerformAction(
            crm.pluginId,
            "crm.link-contact",
            { contactId: resolvedContactId, companyRecordId: resolvedCompanyId },
            companyId,
          )
          .catch(() => undefined);
      }

      let activityId: string | null = attendee.crmActivityId;
      if (logToTimeline && (resolvedContactId || resolvedCompanyId)) {
        const body = buildSessionCrmActivityBody({
          boardTitle,
          session,
          guest: attendee,
          origin: window.location.origin,
        });
        if (resolvedContactId) {
          const act = await pluginsApi.bridgePerformAction(
            crm.pluginId,
            "crm.log-activity",
            { recordType: "contact", recordId: resolvedContactId, kind: "meeting", body },
            companyId,
          );
          activityId = extractCrmId(act.data) ?? activityId;
        }
        if (resolvedCompanyId) {
          const act = await pluginsApi.bridgePerformAction(
            crm.pluginId,
            "crm.log-activity",
            { recordType: "company", recordId: resolvedCompanyId, kind: "meeting", body },
            companyId,
          );
          activityId = activityId ?? extractCrmId(act.data);
        }
      }

      await planningCanvasesApi.linkAttendeeCrm(companyId, boardId, session.id, attendee.id, {
        crmContactId: resolvedContactId,
        crmContactName: resolvedContactName,
        crmCompanyId: resolvedCompanyId,
        crmCompanyName: resolvedCompanyName,
        crmActivityId: activityId,
      });

      await onLinked();
      setEditing(false);
      onToast(
        `Linked ${attendee.guestName ?? "guest"} to CRM${logToTimeline ? " & logged meeting" : ""}`,
        "success",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not link attendee to CRM", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-border bg-background p-2.5 text-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <span className="truncate">{attendee.guestName ?? "Guest"}</span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
              Guest
            </span>
          </div>
          {attendee.guestEmail ? (
            <div className="truncate text-[11px] text-muted-foreground">{attendee.guestEmail}</div>
          ) : null}
        </div>

        {alreadyLinked && !editing ? (
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="size-3" />
              CRM Linked
            </span>
            <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(true)}>
              Edit
            </Button>
          </div>
        ) : null}
      </div>

      {alreadyLinked && !editing ? (
        <div className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
          {attendee.crmContactName ? (
            <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-foreground">
              <UserCheck className="size-3 text-emerald-500" />
              {attendee.crmContactName}
            </span>
          ) : null}
          {attendee.crmCompanyName ? (
            <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-foreground">
              <Building2 className="size-3 text-sky-500" />
              {attendee.crmCompanyName}
            </span>
          ) : null}
        </div>
      ) : crm.pluginId ? (
        <div className="space-y-2 rounded-md bg-muted/30 p-2">
          {suggestion.suggestedContact || suggestion.suggestedCompany ? (
            <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
              Auto-matched:{" "}
              {[
                suggestion.suggestedContact ? `Contact "${suggestion.suggestedContact.name}"` : null,
                suggestion.suggestedCompany ? `Company "${suggestion.suggestedCompany.name}"` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">CRM Contact</span>
              <NativeSelect
                aria-label="Select CRM contact"
                value={contactId}
                disabled={busy}
                onChange={(e) => setContactId(e.target.value)}
              >
                <option value="">None selected…</option>
                {crm.contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.emails[0] ? ` (${c.emails[0]})` : ""}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">CRM Company</span>
              <NativeSelect
                aria-label="Select CRM company"
                value={companyRecId}
                disabled={busy}
                onChange={(e) => setCompanyRecId(e.target.value)}
              >
                <option value="">None selected…</option>
                {crm.companies.map((co) => (
                  <option key={co.id} value={co.id}>
                    {co.name}
                    {co.domain ? ` (${co.domain})` : ""}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>

          {!companyRecId ? (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={newCompanyName}
                onChange={(e) => setNewCompanyName(e.target.value)}
                placeholder="Or new company name…"
                className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs outline-none focus:border-ring"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || !newCompanyName.trim()}
                onClick={() => void saveLink({ createCompany: true, createContact: !contactId })}
              >
                <Plus className="size-3" /> Create Company & Link
              </Button>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
              <input
                type="checkbox"
                checked={logToTimeline}
                onChange={(e) => setLogToTimeline(e.target.checked)}
                className="rounded border-border"
              />
              Log session & recording to CRM timeline
            </label>

            <div className="flex items-center gap-1.5">
              {!contactId ? (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void saveLink({ createContact: true })}
                >
                  {busy ? <Loader2 className="size-3 animate-spin" /> : <UserPlus className="size-3" />}
                  Create Contact & Link
                </Button>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  disabled={busy || (!contactId && !companyRecId)}
                  onClick={() => void saveLink()}
                >
                  {busy ? <Loader2 className="size-3 animate-spin" /> : <Link2 className="size-3" />}
                  Save Link
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">Enable the CRM plugin to link guest attendees to contacts and companies.</p>
      )}
    </div>
  );
}

export function CanvasSessionsDrawer({
  open,
  onOpenChange,
  companyId,
  boardId,
  boardTitle,
  onToast,
}: CanvasSessionsDrawerProps) {
  const queryClient = useQueryClient();
  const [playingId, setPlayingId] = useState<string | null>(null);

  const { data: sessionsData, isLoading } = useQuery({
    queryKey: queryKeys.planningCanvases.sessions(companyId, boardId),
    queryFn: () => planningCanvasesApi.listSessions(companyId, boardId),
    enabled: open,
    refetchInterval: open ? 15_000 : false,
  });

  const { data: pluginsList } = useQuery({
    queryKey: ["plugins", "list"],
    queryFn: () => pluginsApi.list(),
    enabled: open,
    staleTime: 60_000,
  });

  const crmPluginId = useMemo(() => {
    const match = pluginsList?.find((p) => p.pluginKey === "partnersinbiz.crm" && p.status === "ready");
    return match?.id ?? null;
  }, [pluginsList]);

  const { data: crmLoaded } = useQuery({
    queryKey: ["crm-plugin-load", companyId, crmPluginId],
    queryFn: async () => {
      if (!crmPluginId) return null;
      const res = await pluginsApi.bridgePerformAction(crmPluginId, "crm.load", {}, companyId);
      return res.data as {
        accounts?: Array<{ id: string; name: string; domain?: string | null }>;
        contacts?: Array<{ id: string; name: string; emails?: string[] }>;
        links?: Array<{ contactId: string; accountId: string }>;
      };
    },
    enabled: open && Boolean(crmPluginId),
    staleTime: 30_000,
  });

  const crm: CrmDataState = useMemo(
    () => ({
      pluginId: crmPluginId,
      companies: (crmLoaded?.accounts ?? []).map((a) => ({ id: a.id, name: a.name, domain: a.domain ?? null })),
      contacts: (crmLoaded?.contacts ?? []).map((c) => ({ id: c.id, name: c.name, emails: c.emails ?? [] })),
      links: crmLoaded?.links ?? [],
    }),
    [crmPluginId, crmLoaded],
  );

  const sessions = sessionsData?.sessions ?? [];
  const activeSession = sessions.find((s) => s.status === "active") ?? null;

  const refreshSessions = async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.planningCanvases.sessions(companyId, boardId) });
    if (crmPluginId) {
      await queryClient.invalidateQueries({ queryKey: ["crm-plugin-load", companyId, crmPluginId] });
    }
  };

  const startSessionMutation = useMutation({
    mutationFn: () => planningCanvasesApi.startSession(companyId, boardId, { title: `${boardTitle} session` }),
    onSuccess: async () => {
      await refreshSessions();
      onToast("Session started", "success");
    },
    onError: (err) => onToast(err instanceof Error ? err.message : "Could not start session", "error"),
  });

  const endSessionMutation = useMutation({
    mutationFn: (sessionId: string) => planningCanvasesApi.endSession(companyId, boardId, sessionId),
    onSuccess: async () => {
      await refreshSessions();
      onToast("Session ended — you can now review recordings and link guests to CRM", "success");
    },
    onError: (err) => onToast(err instanceof Error ? err.message : "Could not end session", "error"),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto" data-testid="planning-canvas-sessions-drawer">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-6">
            <div>
              <DialogTitle className="flex items-center gap-2">
                <Users className="size-4 text-primary" />
                Canvas Sessions & Recordings
              </DialogTitle>
              <DialogDescription>
                Review session recordings, see who joined, and link external guests to CRM Contacts & Companies.
              </DialogDescription>
            </div>
            {activeSession ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={endSessionMutation.isPending}
                onClick={() => endSessionMutation.mutate(activeSession.id)}
              >
                <StopCircle className="size-3.5 text-rose-500" />
                End active session
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                disabled={startSessionMutation.isPending}
                onClick={() => startSessionMutation.mutate()}
              >
                <Play className="size-3.5" />
                Start session
              </Button>
            )}
          </div>
        </DialogHeader>

        {isLoading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading sessions…
          </div>
        ) : sessions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            No sessions recorded on this board yet. Click <strong>Record</strong>, share a <strong>Guest Invite Link</strong> from Share, or click <strong>Start session</strong> above.
          </div>
        ) : (
          <div className="space-y-4">
            {sessions.map((session) => {
              const guestAttendees = session.attendees.filter((a) => a.kind === "guest");
              const memberCount = session.attendees.filter((a) => a.kind === "member").length;
              return (
                <div key={session.id} className="space-y-3 rounded-xl border border-border bg-card p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">{session.title}</span>
                        <span
                          className={
                            session.status === "active"
                              ? "rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400"
                              : "rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
                          }
                        >
                          {session.status}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Started {new Date(session.startedAt).toLocaleString()}
                        {session.endedAt ? ` · Ended ${new Date(session.endedAt).toLocaleTimeString()}` : ""}
                        {` · ${memberCount} member${memberCount === 1 ? "" : "s"}, ${guestAttendees.length} guest${guestAttendees.length === 1 ? "" : "s"}`}
                      </p>
                    </div>
                  </div>

                  {/* Recordings */}
                  {session.recordings.length > 0 ? (
                    <div className="space-y-2">
                      <h4 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <Film className="size-3.5 text-rose-500" />
                        Recordings ({session.recordings.length})
                      </h4>
                      {session.recordings.map((rec) => (
                        <div key={rec.id} className="space-y-2 rounded-lg border border-border bg-muted/20 p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="min-w-0">
                              <div className="truncate font-medium text-foreground">{rec.title}</div>
                              <div className="text-[11px] text-muted-foreground">
                                {rec.durationMs !== null ? `${formatRecordingDuration(rec.durationMs)} · ` : ""}
                                {formatBytes(rec.byteSize)} · {new Date(rec.createdAt).toLocaleString()}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Button
                                type="button"
                                size="xs"
                                variant="secondary"
                                onClick={() => setPlayingId(playingId === rec.id ? null : rec.id)}
                              >
                                <Play className="size-3" />
                                {playingId === rec.id ? "Hide player" : "Play"}
                              </Button>
                              <a
                                href={rec.contentPath}
                                download={`${rec.title.replace(/[^a-z0-9-_]+/gi, "-")}.webm`}
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground hover:bg-accent"
                              >
                                <Download className="size-3" />
                                Download
                              </a>
                            </div>
                          </div>
                          {playingId === rec.id ? (
                            <video
                              controls
                              preload="metadata"
                              src={rec.contentPath}
                              className="max-h-72 w-full rounded-md bg-black"
                            />
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {/* External Guest Attendees & CRM Linking */}
                  {guestAttendees.length > 0 ? (
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold text-foreground">
                        External Guests ({guestAttendees.length})
                      </h4>
                      {guestAttendees.map((guest) => (
                        <GuestAttendeeRow
                          key={guest.id}
                          companyId={companyId}
                          boardId={boardId}
                          boardTitle={boardTitle}
                          session={session}
                          attendee={guest}
                          crm={crm}
                          onLinked={refreshSessions}
                          onToast={onToast}
                        />
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      No external guests joined this session yet. Share a Guest Invite Link from the Share button to invite clients.
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
