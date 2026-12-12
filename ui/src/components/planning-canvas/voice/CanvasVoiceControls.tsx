import { Circle, Headphones, Loader2, Mic, MicOff, PhoneOff, Square, Video } from "lucide-react";
import { MOBILE_TAP_H } from "@/components/planning-canvas/canvas-constants";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { CanvasVoiceController } from "@/components/planning-canvas/voice/useCanvasVoice";
import { formatRecordingDuration } from "@/components/planning-canvas/voice/useCanvasRecorder";

interface CanvasVoiceControlsProps {
  voice: CanvasVoiceController;
  allowVoice?: boolean;
  /** True when someone else on the board is currently recording. */
  remoteRecording?: boolean;
  recorder?: {
    recording: boolean;
    uploading: boolean;
    elapsedMs: number;
    startRecording: () => void;
    stopRecording: () => void;
  };
}

/**
 * Voice huddle + screen recording toolbar controls shared between the main
 * Planning Canvas (`BoardBar`) and the standalone external `GuestBoardView`.
 */
export function CanvasVoiceControls({
  voice,
  allowVoice = true,
  remoteRecording = false,
  recorder,
}: CanvasVoiceControlsProps) {
  const peerCount = voice.voicePeers.length;
  const totalInVoice = peerCount + (voice.joined ? 1 : 0);

  return (
    <div className="flex shrink-0 items-center gap-1" data-testid="planning-canvas-voice-controls">
      {allowVoice ? (
        voice.joined ? (
          <div className="inline-flex items-center gap-0.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-0.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className={cn(
                MOBILE_TAP_H,
                "h-6 px-2 text-xs",
                voice.muted
                  ? "text-muted-foreground hover:text-foreground"
                  : voice.speaking
                    ? "bg-emerald-500/20 text-emerald-500"
                    : "text-emerald-600 dark:text-emerald-400",
              )}
              onClick={voice.toggleMute}
              title={voice.muted ? "Unmute microphone" : "Mute microphone"}
              data-testid="planning-canvas-voice-mute"
            >
              {voice.muted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
              <span className="max-lg:sr-only">{voice.muted ? "Muted" : "Live"}</span>
              {totalInVoice > 1 ? (
                <span className="ml-0.5 rounded-full bg-emerald-500/20 px-1.5 text-[10px] font-semibold">
                  {totalInVoice}
                </span>
              ) : null}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-1.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={voice.leaveVoice}
              title="Leave voice huddle"
              aria-label="Leave voice huddle"
              data-testid="planning-canvas-voice-leave"
            >
              <PhoneOff className="size-3.5" />
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            size="xs"
            variant={peerCount > 0 ? "secondary" : "outline"}
            className={cn(MOBILE_TAP_H, peerCount > 0 && "border-emerald-500/50 text-emerald-600 dark:text-emerald-400")}
            disabled={voice.joining}
            onClick={() => void voice.joinVoice()}
            title={peerCount > 0 ? `Join voice huddle (${peerCount} in voice)` : "Start or join a voice huddle"}
            data-testid="planning-canvas-voice-join"
          >
            {voice.joining ? <Loader2 className="size-3.5 animate-spin" /> : <Headphones className="size-3.5" />}
            <span className="max-lg:sr-only">{peerCount > 0 ? `Join voice (${peerCount})` : "Voice"}</span>
            {peerCount > 0 ? <span className="text-[10px] font-semibold lg:hidden">{peerCount}</span> : null}
          </Button>
        )
      ) : null}

      {recorder ? (
        recorder.recording ? (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            className={cn(MOBILE_TAP_H, "gap-1.5")}
            onClick={recorder.stopRecording}
            title="Stop recording session"
            data-testid="planning-canvas-record-stop"
          >
            <Square className="size-3 fill-current" />
            <span className="font-mono text-[11px]">{formatRecordingDuration(recorder.elapsedMs)}</span>
          </Button>
        ) : recorder.uploading ? (
          <Button type="button" size="xs" variant="outline" disabled className={MOBILE_TAP_H}>
            <Loader2 className="size-3.5 animate-spin" />
            <span className="max-lg:sr-only">Saving…</span>
          </Button>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className={MOBILE_TAP_H}
            onClick={() => void recorder.startRecording()}
            title="Record canvas screen and session voice"
            data-testid="planning-canvas-record-start"
          >
            <Video className="size-3.5 text-rose-500" />
            <span className="max-xl:sr-only">Record</span>
          </Button>
        )
      ) : null}

      {remoteRecording && !recorder?.recording ? (
        <span
          className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-600 dark:text-rose-400"
          title="A session participant is recording"
          data-testid="planning-canvas-remote-recording"
        >
          <Circle className="size-2 animate-pulse fill-rose-500 text-rose-500" />
          REC
        </span>
      ) : null}
    </div>
  );
}
