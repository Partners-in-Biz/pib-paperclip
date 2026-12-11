import { useCallback, useEffect, useRef, useState } from "react";

export interface UseCanvasRecorderOptions {
  /** Optional mixed audio stream from the active voice huddle (local mic + remote peers). */
  getMixedVoiceAudio: () => MediaStream | null;
  /** Called when recording starts or stops so presence broadcasts a recording indicator. */
  onRecordingStateChange?: (recording: boolean) => void;
  /** Called with the completed recording blob, mime type, and duration in ms. */
  onComplete: (result: { blob: Blob; mimeType: string; durationMs: number }) => Promise<void> | void;
  onError?: (message: string) => void;
}

function pickRecordingMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "video/webm";
  const candidates = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
    "video/mp4",
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return "video/webm";
}

/**
 * Browser screen + mixed-voice recorder for Planning Canvas sessions.
 * Captures the canvas tab/screen via `getDisplayMedia` (preferring the current
 * tab) and mixes in the active voice huddle audio (or local mic if not in voice)
 * using Web Audio API, producing a WebM recording ready for upload.
 */
export function useCanvasRecorder({
  getMixedVoiceAudio,
  onRecordingStateChange,
  onComplete,
  onError,
}: UseCanvasRecorderOptions) {
  const [recording, setRecording] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const displayStreamRef = useRef<MediaStream | null>(null);
  const fallbackMicRef = useRef<MediaStream | null>(null);
  const mixCtxRef = useRef<AudioContext | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const startedAtRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onRecordingStateChangeRef = useRef(onRecordingStateChange);
  onRecordingStateChangeRef.current = onRecordingStateChange;

  const cleanupStreams = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (displayStreamRef.current) {
      for (const track of displayStreamRef.current.getTracks()) track.stop();
      displayStreamRef.current = null;
    }
    if (fallbackMicRef.current) {
      for (const track of fallbackMicRef.current.getTracks()) track.stop();
      fallbackMicRef.current = null;
    }
    if (mixCtxRef.current) {
      void mixCtxRef.current.close().catch(() => undefined);
      mixCtxRef.current = null;
    }
  }, []);

  const stopRecording = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        cleanupStreams();
        setRecording(false);
        onRecordingStateChangeRef.current?.(false);
      }
    }
  }, [cleanupStreams]);

  const startRecording = useCallback(async () => {
    if (recording || uploading) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === "undefined") {
      onError?.("Screen recording is not supported in this browser.");
      return;
    }

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 },
        audio: true,
        // Hint Chrome/Edge to highlight the current Canvas tab first.
        ...({ preferCurrentTab: true } as Record<string, unknown>),
      });
      displayStreamRef.current = displayStream;

      const tracks: MediaStreamTrack[] = [...displayStream.getVideoTracks()];

      // Mix all available audio sources: active voice huddle (local + remote peers),
      // optional tab/system audio from getDisplayMedia, or a fallback local mic.
      const voiceStream = getMixedVoiceAudio();
      let extraMic: MediaStream | null = null;
      if (!voiceStream && navigator.mediaDevices.getUserMedia) {
        try {
          extraMic = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false,
          });
          fallbackMicRef.current = extraMic;
        } catch {
          // User may decline mic; record video + tab audio only.
        }
      }

      const audioSources: MediaStream[] = [];
      if (displayStream.getAudioTracks().length > 0) {
        audioSources.push(new MediaStream(displayStream.getAudioTracks()));
      }
      if (voiceStream && voiceStream.getAudioTracks().length > 0) {
        audioSources.push(voiceStream);
      } else if (extraMic && extraMic.getAudioTracks().length > 0) {
        audioSources.push(extraMic);
      }

      if (audioSources.length === 1) {
        tracks.push(...audioSources[0]!.getAudioTracks());
      } else if (audioSources.length > 1) {
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (Ctx) {
          const ctx = new Ctx();
          mixCtxRef.current = ctx;
          const dest = ctx.createMediaStreamDestination();
          for (const srcStream of audioSources) {
            try {
              ctx.createMediaStreamSource(srcStream).connect(dest);
            } catch {
              // ignore unmixable source
            }
          }
          tracks.push(...dest.stream.getAudioTracks());
        } else {
          tracks.push(...audioSources[0]!.getAudioTracks());
        }
      }

      const combined = new MediaStream(tracks);
      const mimeType = pickRecordingMimeType();
      const recorder = new MediaRecorder(combined, {
        mimeType,
        videoBitsPerSecond: 2_500_000,
        audioBitsPerSecond: 128_000,
      });
      recorderRef.current = recorder;
      chunksRef.current = [];
      startedAtRef.current = Date.now();
      setElapsedMs(0);

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
      };

      recorder.onstop = () => {
        const durationMs = Math.max(0, Date.now() - startedAtRef.current);
        const blob = new Blob(chunksRef.current, { type: mimeType.split(";", 1)[0] || "video/webm" });
        chunksRef.current = [];
        recorderRef.current = null;
        cleanupStreams();
        setRecording(false);
        onRecordingStateChangeRef.current?.(false);

        if (blob.size > 0) {
          setUploading(true);
          Promise.resolve(onCompleteRef.current({ blob, mimeType: blob.type || "video/webm", durationMs }))
            .catch((err) => {
              onError?.(err instanceof Error ? err.message : "Failed to save recording");
            })
            .finally(() => setUploading(false));
        }
      };

      // If the user clicks the browser's built-in "Stop sharing" banner, finish cleanly.
      const videoTrack = displayStream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.onended = () => {
          if (recorderRef.current && recorderRef.current.state !== "inactive") {
            recorderRef.current.stop();
          }
        };
      }

      recorder.start(1000);
      setRecording(true);
      onRecordingStateChangeRef.current?.(true);
      timerRef.current = setInterval(() => {
        setElapsedMs(Date.now() - startedAtRef.current);
      }, 500);
    } catch (err) {
      cleanupStreams();
      const msg = err instanceof Error ? err.message : "Could not start screen recording";
      if (!/cancel|abort|NotAllowed/i.test(msg)) {
        onError?.(msg);
      }
    }
  }, [recording, uploading, getMixedVoiceAudio, cleanupStreams, onError]);

  useEffect(() => {
    return () => {
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      cleanupStreams();
    };
  }, [cleanupStreams]);

  return {
    recording,
    uploading,
    elapsedMs,
    startRecording,
    stopRecording,
  };
}

export function formatRecordingDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}
