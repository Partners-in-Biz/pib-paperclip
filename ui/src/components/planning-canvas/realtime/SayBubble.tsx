import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

/** How long a bubble stays after its last change (matches the sender's own clear). */
export const SAY_FADE_MS = 6000;

/** A peer's cursor chat, drawn as plain text (a React text child, never HTML). */
export function SayBubble({ text, label, flip, className }: { text: string; label: string; flip?: boolean; className?: string }) {
  const [gone, setGone] = useState<string | null>(null);
  useEffect(() => {
    setGone(null);
    const timer = setTimeout(() => setGone(text), SAY_FADE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  if (gone === text) return null;
  return (
    <span
      data-testid="planning-canvas-remote-say"
      aria-label={`${label} says`}
      className={cn(flip ? "absolute left-0 top-full mt-1 w-max -translate-x-full" : "ml-3 mt-1 block w-fit", "max-w-48 break-words rounded-md border border-border bg-background px-1.5 py-0.5 text-xs text-foreground shadow-sm", className)}
    >
      {text}
    </span>
  );
}
