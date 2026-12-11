import { useMemo, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Film } from "lucide-react";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { MOBILE_TAP_H } from "@/components/planning-canvas/canvas-constants";
import { CanvasSessionsDrawer } from "@/components/planning-canvas/sessions/CanvasSessionsDrawer";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { CanvasVoiceControls } from "@/components/planning-canvas/voice/CanvasVoiceControls";
import { useCanvasRecorder } from "@/components/planning-canvas/voice/useCanvasRecorder";
import { useCanvasVoice } from "@/components/planning-canvas/voice/useCanvasVoice";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Mounts Voice Huddle, Session Screen Recording, and the Sessions / CRM Linking
 * drawer directly inside `BoardBar` for the active Planning Canvas board.
 */
export function BoardVoiceSessionControls({ c }: { c: CanvasController }) {
  if (!c.selectedCompanyId || !c.activeBoard?.id || !c.realtime?.view) return null;
  return (
    <BoardVoiceSessionControlsInner
      c={c}
      companyId={c.selectedCompanyId}
      boardId={c.activeBoard.id}
      boardTitle={c.activeBoard.title ?? "Canvas"}
    />
  );
}

function BoardVoiceSessionControlsInner({
  c,
  companyId,
  boardId,
  boardTitle,
}: {
  c: CanvasController;
  companyId: string;
  boardId: string;
  boardTitle: string;
}) {
  const queryClient = useQueryClient();
  const [sessionsOpen, setSessionsOpen] = useState(false);

  const { view, clientId, sendSignal, subscribeSignal, setVoicePresence, setRecordingPresence } = c.realtime;
  const { peers } = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot);

  const { data: iceData } = useQuery({
    queryKey: queryKeys.planningCanvases.iceServers(companyId, boardId),
    queryFn: () => planningCanvasesApi.iceServers(companyId, boardId),
    staleTime: 5 * 60_000,
  });

  const { data: sessionsData } = useQuery({
    queryKey: queryKeys.planningCanvases.sessions(companyId, boardId),
    queryFn: () => planningCanvasesApi.listSessions(companyId, boardId),
    staleTime: 30_000,
  });

  const voice = useCanvasVoice({
    enabled: true,
    clientId,
    peers,
    iceServers: iceData?.iceServers ?? [],
    sendSignal,
    subscribeSignal,
    setVoicePresence,
    onError: (msg) => c.pushToast({ title: msg, tone: "error" }),
  });

  const recorder = useCanvasRecorder({
    getMixedVoiceAudio: voice.getMixedAudioStream,
    onRecordingStateChange: setRecordingPresence,
    onError: (msg) => c.pushToast({ title: msg, tone: "error" }),
    onComplete: async ({ blob, durationMs }) => {
      const session = await planningCanvasesApi.startSession(companyId, boardId, {
        title: `${boardTitle} session`,
      });
      await planningCanvasesApi.uploadRecording(companyId, boardId, session.id, {
        blob,
        filename: `${boardTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "canvas"}-${Date.now()}.webm`,
        title: `${boardTitle} recording`,
        durationMs,
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.planningCanvases.sessions(companyId, boardId) });
      c.pushToast({ title: "Session recording saved", tone: "success" });
      setSessionsOpen(true);
    },
  });

  const remoteRecording = useMemo(() => peers.some((p) => p.recording === true), [peers]);

  const unlinkedGuestCount = useMemo(() => {
    const sessions = sessionsData?.sessions ?? [];
    let count = 0;
    for (const s of sessions) {
      for (const a of s.attendees) {
        if (a.kind === "guest" && !a.crmContactId && !a.crmCompanyId) count += 1;
      }
    }
    return count;
  }, [sessionsData]);

  const hasActiveSession = useMemo(
    () => (sessionsData?.sessions ?? []).some((s) => s.status === "active"),
    [sessionsData],
  );

  return (
    <>
      <CanvasVoiceControls
        voice={voice}
        allowVoice
        remoteRecording={remoteRecording}
        recorder={recorder}
      />

      <Button
        type="button"
        size="xs"
        variant={hasActiveSession ? "secondary" : "outline"}
        className={MOBILE_TAP_H}
        title="View session recordings and link guest attendees to CRM"
        onClick={() => setSessionsOpen(true)}
        data-testid="planning-canvas-sessions-button"
      >
        <Film className="size-3.5 text-sky-500" />
        <span className="max-xl:sr-only">Sessions</span>
        {unlinkedGuestCount > 0 ? (
          <span
            className="rounded-full bg-amber-500/20 px-1.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400"
            title={`${unlinkedGuestCount} guest attendee${unlinkedGuestCount === 1 ? "" : "s"} not linked to CRM`}
          >
            {unlinkedGuestCount}
          </span>
        ) : null}
      </Button>

      <CanvasSessionsDrawer
        open={sessionsOpen}
        onOpenChange={setSessionsOpen}
        companyId={companyId}
        boardId={boardId}
        boardTitle={boardTitle}
        onToast={(title, tone) => c.pushToast({ title, tone })}
      />
    </>
  );
}
