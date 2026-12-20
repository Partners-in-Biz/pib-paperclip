import { useState } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import {
  CANVAS_NODE_COLORS,
  PLANNING_CANVAS_THEME_FONTS,
  parsePlanningCanvasTheme,
  type CanvasNodeColor,
  type PlanningCanvasTheme,
  type PlanningCanvasThemeFont,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { CANVAS_FONT_LABELS } from "@/lib/planning-canvas-fonts";
import { CANVAS_THEME_PICKER_FALLBACK, canvasColorLowContrast } from "@/lib/planning-canvas-theme";

const HEX = /^#[0-9a-f]{6}$/i;

function draftOf(theme: PlanningCanvasTheme | null): Record<CanvasNodeColor, string> {
  return Object.fromEntries(CANVAS_NODE_COLORS.map((token) => [token, theme?.colors?.[token] ?? ""])) as Record<CanvasNodeColor, string>;
}

const FONT_SLOTS = [
  { slot: "heading", label: "Heading font", hint: "Frames, titles and text" },
  { slot: "body", label: "Body font", hint: "Stickies and notes" },
] as const;

interface PaletteEditorProps {
  /** Label prefix for accessibility, e.g. "Board" or "Company". */
  label: string;
  theme: PlanningCanvasTheme | null;
  /** Saves the colours and the two fonts. Rejects with the server's message. */
  onSave: (theme: PlanningCanvasTheme) => Promise<void>;
  /** The "reset to default" action: clears the whole theme. */
  onReset: () => Promise<void>;
  disabled?: boolean;
}

/** Seven token swatches with a hex input each, a reset per token and one to clear the lot. */
export function PaletteEditor({ label, theme, onSave, onReset, disabled = false }: PaletteEditorProps) {
  const [draft, setDraft] = useState(() => draftOf(theme));
  const [fonts, setFonts] = useState<{ heading?: PlanningCanvasThemeFont; body?: PlanningCanvasThemeFont }>(() => ({ ...theme?.fonts }));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const invalid = (token: CanvasNodeColor) => draft[token] !== "" && !HEX.test(draft[token]);
  const anyInvalid = CANVAS_NODE_COLORS.some(invalid);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The change was refused.");
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const colors = Object.fromEntries(CANVAS_NODE_COLORS.filter((t) => draft[t] !== "").map((t) => [t, draft[t]!.toLowerCase()]));
    const next = { ...(Object.keys(fonts).length > 0 ? { fonts } : {}), colors };
    const parsed = parsePlanningCanvasTheme(next);
    if (!parsed.success) {
      setError(parsed.message);
      return;
    }
    void run(() => onSave(parsed.data));
  }

  return (
    <div className="grid min-w-0 gap-2" data-testid="canvas-palette-editor">
      <ul className="grid min-w-0 gap-2">
        {CANVAS_NODE_COLORS.map((token) => {
          const value = draft[token];
          const bad = invalid(token);
          const low = !bad && value !== "" && canvasColorLowContrast(value, dark);
          return (
            <li key={token} className="grid min-w-0 gap-1">
              <div className="flex min-w-0 items-center gap-2">
                <input
                  type="color"
                  aria-label={`${label} ${token} colour`}
                  value={HEX.test(value) ? value.toLowerCase() : CANVAS_THEME_PICKER_FALLBACK}
                  disabled={disabled || busy}
                  onChange={(e) => setDraft((d) => ({ ...d, [token]: e.target.value }))}
                  className="size-8 shrink-0 cursor-pointer rounded-md border border-border bg-transparent p-0.5"
                />
                <span className="w-16 shrink-0 text-xs capitalize text-muted-foreground">{token}</span>
                <input
                  type="text"
                  aria-label={`${label} ${token} hex`}
                  aria-invalid={bad}
                  placeholder="default"
                  maxLength={7}
                  value={value}
                  disabled={disabled || busy}
                  onChange={(e) => setDraft((d) => ({ ...d, [token]: e.target.value.trim() }))}
                  className="h-8 w-full min-w-0 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-ring aria-invalid:border-destructive"
                />
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Reset ${token}`}
                  title={`Reset ${token}`}
                  disabled={disabled || busy || value === ""}
                  onClick={() => setDraft((d) => ({ ...d, [token]: "" }))}
                >
                  <RotateCcw className="size-3.5" />
                </Button>
              </div>
              {bad ? <p className="text-xs text-destructive">Use a # and six hex digits.</p> : null}
              {low ? (
                <p role="status" className="flex items-start gap-1 text-xs text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" />
                  Text on this colour is below 3:1 contrast and may be hard to read.
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        {FONT_SLOTS.map(({ slot, label: slotLabel, hint }) => (
          <label key={slot} className="grid min-w-0 gap-1 text-xs text-muted-foreground">
            <span>{slotLabel} <span className="opacity-70">({hint})</span></span>
            <select
              aria-label={`${label} ${slot} font`}
              value={fonts[slot] ?? ""}
              disabled={disabled || busy}
              onChange={(e) => {
                const value = e.target.value as PlanningCanvasThemeFont | "";
                setFonts((f) => {
                  const { [slot]: _dropped, ...rest } = f;
                  return value === "" ? rest : { ...rest, [slot]: value };
                });
              }}
              className="h-8 w-full min-w-0 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
            >
              <option value="">Default</option>
              {PLANNING_CANVAS_THEME_FONTS.map((id) => (
                <option key={id} value={id}>{CANVAS_FONT_LABELS[id]}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="xs" variant="ghost" disabled={disabled || busy} onClick={() => void run(async () => { await onReset(); setDraft(draftOf(null)); setFonts({}); })}>
          Reset to default theme
        </Button>
        <Button type="button" size="xs" disabled={disabled || busy || anyInvalid} onClick={save}>
          Save palette
        </Button>
      </div>
    </div>
  );
}
