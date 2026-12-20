import { useEffect, useRef, useState } from "react";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

export const SAY_MAX = 120;
const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * Cursor chat (PAR-21343): press "/" on the board, type next to your cursor.
 * Typing shares the text live; Enter keeps it for 6 s and Escape clears it.
 * Text only, never stored: it rides on presence.
 */
export function CursorChatInput({ c }: { c: CanvasController }) {
  const { canvasRef } = c;
  const setSay = c.realtime?.setSay;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [at, setAt] = useState({ x: 24, y: 24 });
  const inputRef = useRef<HTMLInputElement>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onMove = (event: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      lastPointer.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    el.addEventListener("pointermove", onMove, { passive: true });
    return () => el.removeEventListener("pointermove", onMove);
  }, [canvasRef]);

  useEffect(() => {
    if (!setSay) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return;
      // Claim "/" before the global quick-search shortcut (a bubble listener on document) sees it.
      event.preventDefault();
      event.stopPropagation();
      setAt(lastPointer.current ?? { x: 24, y: 24 });
      setOpen(true);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [setSay]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (!open || !setSay) return null;
  const close = (clear: boolean) => {
    if (clear) setSay(null);
    setText("");
    setOpen(false);
  };
  return (
    <input
      ref={inputRef}
      data-testid="planning-canvas-say-input"
      aria-label="Say something at your cursor"
      value={text}
      maxLength={SAY_MAX}
      placeholder="Say something"
      className="absolute z-50 w-48 max-w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      style={{ left: Math.max(0, at.x + 16), top: at.y + 16 }}
      onChange={(event) => {
        setText(event.target.value);
        setSay(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") close(true);
        else if (event.key === "Enter") close(false);
        event.stopPropagation();
      }}
      onBlur={() => close(false)}
    />
  );
}
