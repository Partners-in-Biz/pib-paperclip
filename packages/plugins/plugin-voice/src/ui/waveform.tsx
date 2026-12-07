import { useEffect, useState } from "react";

export interface AudioWaveformProps {
  /** Normalized 0..1 microphone input level. */
  micLevel: number;
  /** Normalized 0..1 agent playback level. */
  voiceLevel: number;
  /** Visual state of the live voice call. */
  mode: "idle" | "listening" | "hearing" | "working" | "speaking" | "muted" | "error";
}

/** Symmetric 12-bar weights so the waveform looks crisp on desktop and never crowds controls on 390px mobile. */
const BAR_WEIGHTS = [
  0.32, 0.52, 0.76, 0.92, 1.0, 0.86,
  0.86, 1.0, 0.92, 0.76, 0.52, 0.32,
] as const;

const MIN_BAR_PX = 4;
const MAX_BAR_PX = 26;

/**
 * Compact multi-bar audio waveform for the inline live-voice composer bar.
 * Reacts smoothly to mic / agent playback levels, gently shimmers while looking something up,
 * and flattens cleanly when muted.
 */
export function AudioWaveform({ micLevel, voiceLevel, mode }: AudioWaveformProps) {
  const [phase, setPhase] = useState(0);

  useEffect(() => {
    if (mode === "muted" || mode === "error" || mode === "idle") return;
    const id = window.setInterval(() => setPhase((p) => (p + 1) % 360), 90);
    return () => window.clearInterval(id);
  }, [mode]);

  const rawEnergy = mode === "speaking" ? voiceLevel : mode === "listening" || mode === "hearing" ? micLevel : 0;
  // Boost subtle speech levels so normal conversational volume moves the bars expressively.
  const energy = Math.min(1, Math.sqrt(Math.max(0, rawEnergy) * 2.4));

  const barColor =
    mode === "muted" || mode === "error"
      ? "var(--muted-foreground)"
      : mode === "speaking"
        ? "var(--foreground)"
        : mode === "working"
          ? "var(--muted-foreground)"
          : "var(--primary, var(--foreground))";

  return (
    <div
      data-pib-voice="waveform"
      data-pib-voice-wave-mode={mode}
      aria-hidden="true"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 3,
        height: MAX_BAR_PX + 4,
        flex: "0 1 auto",
        minWidth: 64,
        padding: "0 2px",
        overflow: "hidden",
      }}
    >
      {BAR_WEIGHTS.map((weight, i) => {
        let height = MIN_BAR_PX;
        if (mode === "muted" || mode === "error") {
          height = MIN_BAR_PX;
        } else if (mode === "working") {
          const wave = 0.5 + 0.5 * Math.sin(phase * 0.35 - i * 0.48);
          height = MIN_BAR_PX + Math.round((4 + wave * 11) * weight);
        } else if (mode === "speaking" || mode === "hearing" || mode === "listening") {
          const ripple = 0.5 + 0.5 * Math.sin(phase * 0.55 + i * 0.85);
          const baseline = mode === "listening" ? 0.14 : 0.24;
          const amplitude = Math.max(baseline, energy * (0.65 + 0.35 * ripple));
          height = MIN_BAR_PX + Math.round(amplitude * (MAX_BAR_PX - MIN_BAR_PX) * weight);
        }
        return (
          <span
            key={i}
            style={{
              width: 3,
              height,
              borderRadius: 999,
              background: barColor,
              opacity: mode === "muted" ? 0.35 : mode === "working" ? 0.65 : 0.92,
              transition: "height 85ms ease-out, background 180ms ease, opacity 180ms ease",
              flexShrink: 0,
            }}
          />
        );
      })}
    </div>
  );
}
