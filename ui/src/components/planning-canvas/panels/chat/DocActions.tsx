import { cn } from "@/lib/utils";

export const BOARD_TO_DOC_INSTRUCTION =
  "Turn this into one markdown node: write a clear document that covers its content. Follow the create recipe (doc). Add one node; do not change or delete the existing ones.";
export const REWRITE_INSTRUCTION =
  "Rewrite the selected markdown nodes so they read clearly. Keep the meaning, the headings and the links. Edit each node's markdown in place.";
export const GRAMMAR_INSTRUCTION =
  "Fix the spelling and grammar in the selected markdown nodes. Change nothing else. Edit each node's markdown in place.";
export const translateInstruction = (language: string) =>
  `Translate the selected markdown nodes to ${language}. Keep the markdown structure and the links. Edit each node's markdown in place.`;
export const toneInstruction = (tone: string) =>
  `Change the tone of the selected markdown nodes to ${tone}. Keep the meaning and the structure. Edit each node's markdown in place.`;

export const DOC_LANGUAGES = ["Afrikaans", "English", "French", "German", "Portuguese", "Spanish", "Zulu"] as const;
export const DOC_TONES = ["Professional", "Friendly", "Concise", "Formal", "Casual"] as const;

const chip =
  "shrink-0 rounded-full border border-border bg-muted px-2.5 py-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-md:h-11";

/**
 * Doc writing actions (PAR-19778; plan D 12a, E 12): "Board to doc" for the board or a frame, and Rewrite,
 * Grammar, Translate and Tone for a markdown selection. Presentational: the panel sends, one message per click.
 */
export function DocActions({
  disabled,
  markdownCount,
  frameSelected,
  onBoardToDoc,
  onWrite,
}: {
  disabled: boolean;
  markdownCount: number;
  frameSelected: boolean;
  onBoardToDoc: () => void;
  onWrite: (instruction: string) => void;
}) {
  const noDoc = disabled || markdownCount === 0;
  return (
    <div data-testid="canvas-doc-actions" role="group" aria-label="Doc actions" className="flex min-w-0 flex-wrap gap-1 border-b border-border px-3 py-2 max-md:shrink-0 max-md:flex-nowrap max-md:border-b-0 max-md:py-1">
      <button type="button" disabled={disabled} className={chip} onClick={onBoardToDoc}>
        {frameSelected ? "Frame to doc" : "Board to doc"}
      </button>
      <button type="button" disabled={noDoc} className={chip} onClick={() => onWrite(REWRITE_INSTRUCTION)}>
        Rewrite
      </button>
      <button type="button" disabled={noDoc} className={chip} onClick={() => onWrite(GRAMMAR_INSTRUCTION)}>
        Grammar
      </button>
      <select
        aria-label="Translate"
        disabled={noDoc}
        value=""
        className={cn(chip, "max-w-full")}
        onChange={(e) => e.target.value && onWrite(translateInstruction(e.target.value))}
      >
        <option value="">Translate…</option>
        {DOC_LANGUAGES.map((l) => (
          <option key={l} value={l}>
            {l}
          </option>
        ))}
      </select>
      <select
        aria-label="Tone"
        disabled={noDoc}
        value=""
        className={cn(chip, "max-w-full")}
        onChange={(e) => e.target.value && onWrite(toneInstruction(e.target.value.toLowerCase()))}
      >
        <option value="">Tone…</option>
        {DOC_TONES.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
    </div>
  );
}
