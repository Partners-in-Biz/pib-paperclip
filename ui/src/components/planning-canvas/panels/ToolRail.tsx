import { useState, type ReactNode } from "react";
import { BookText, ArrowRight, Frame, Globe, Hand, Keyboard, Link2, ListTree, MessageSquare, MousePointer2, FileText, Table2, Columns3, CalendarRange, NotebookPen, Pen, Presentation, PanelsTopLeft, Plus, Shapes, StickyNote, Timer, Type, Vote, Workflow, X } from "lucide-react";
import { type CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { ShapePicker } from "@/components/planning-canvas/toolbar/ShapePicker";
import { DocTemplateMenu } from "@/components/planning-canvas/panels/DocTemplateMenu";
import { FileUploadButton } from "@/components/planning-canvas/files/FileUploadButton";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useEngageBoard } from "@/components/planning-canvas/panels/engage/engage-hooks";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";

/** The tool-rail URL field: an `https://` link becomes a web link card (PAR-14389 C.5). */
function WebLinkField({ insertWebLinkNode, onClose }: { insertWebLinkNode: CanvasController["insertWebLinkNode"]; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      role="dialog"
      aria-label="Add web link"
      data-testid="planning-canvas-weblink-field"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const problem = insertWebLinkNode(url);
        setError(problem);
        if (!problem) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      className={cn(
        "pointer-events-auto absolute left-16 top-1/2 z-30 flex w-80 -translate-y-1/2 flex-col gap-2 rounded-xl border border-border bg-popover p-3 shadow-lg",
        // Under 768 px the floating Chat button sits at bottom-20 (h-11, so up to 124 px): keep the
        // sheet above it and on top, so the Add button is the tap target (PAR-14425, release check PAR-14429).
        "max-md:inset-x-2 max-md:bottom-36 max-md:z-40 max-md:left-2 max-md:top-auto max-md:w-auto max-md:translate-y-0",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="planning-canvas-weblink-url" className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Web link or YouTube video
        </label>
        <button type="button" aria-label="Close" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
          <X className="size-3.5" />
        </button>
      </div>
      <div className="flex gap-2">
        <input
          id="planning-canvas-weblink-url"
          autoFocus
          type="url"
          inputMode="url"
          placeholder="https://"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setError(null);
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "planning-canvas-weblink-error" : undefined}
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button type="submit" size="sm" disabled={!url.trim()}>
          Add
        </Button>
      </div>
      {error ? (
        <p id="planning-canvas-weblink-error" role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}

const RAIL_BUTTON = "flex size-9 shrink-0 max-md:size-11 items-center justify-center rounded-lg transition-colors";
const RAIL_ACTIVE = "bg-foreground text-background shadow-xs";
const RAIL_IDLE = "text-muted-foreground hover:bg-accent hover:text-foreground";
const MENU_ITEM = "flex min-h-9 max-md:min-h-11 min-w-0 items-center gap-2 rounded-lg px-2 text-left text-sm transition-colors disabled:opacity-50";

/** A rail menu. Closed it stays mounted (only hidden), so the file picker survives the menu closing. */
function Flyout({ label, open, onClose, children }: { label: string; open: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <div
      role="group"
      aria-label={label}
      hidden={!open}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      className={cn(
        "pointer-events-auto absolute left-16 top-1/2 z-40 max-h-5/6 w-80 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-popover p-2 shadow-lg",
        "max-md:inset-x-2 max-md:bottom-36 max-md:left-2 max-md:top-auto max-md:max-h-96 max-md:w-auto max-md:translate-y-0",
        open && "grid grid-cols-2 content-start gap-1",
      )}
    >
      <div className="col-span-2 px-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      {children}
    </div>
  );
}

export function ToolRail({ c }: { c: CanvasController }) {
  const {
    tool,
    setTool,
    setConnectFromId,
    notesDrawerOpen,
    setNotesDrawerOpen,
    insertPanelOpen,
    setInsertPanelOpen,
    insertTypedNode,
    outlineOpen,
    slidesOpen,
    setSlidesOpen,
    setOutlineOpen,
    setCheatSheetOpen,
    insertWebLinkNode,
    addNodeAt,
    getViewportCenterWorld,
  } = c;
  // Poll and timer tools: editors only, and hidden once the server says engage is switched off.
  const engage = useEngageBoard(c.selectedCompanyId, c.activeBoard?.id);
  const showEngage = !engage.off && canEditBoard(c.activeBoard);
  const [webLinkOpen, setWebLinkOpen] = useState(false);
  const [docsOpen, setDocsOpen] = useState(false);
  const [shapesOpen, setShapesOpen] = useState(false);
  // The rail holds the drawing tools; everything else sits in two menus so it fits any screen.
  const [menu, setMenu] = useState<"add" | "panels" | null>(null);
  const closePopovers = () => {
    setWebLinkOpen(false);
    setDocsOpen(false);
    setShapesOpen(false);
  };
  const pick = (action: () => void) => {
    setMenu(null);
    action();
  };
  // Under 768 px the rail is a bottom sheet (C19): a horizontal strip pinned to the bottom edge.
  // The URL field sits outside the rail: the strip scrolls sideways there and would clip it.
  return (
    <>
    {webLinkOpen ? <WebLinkField insertWebLinkNode={insertWebLinkNode} onClose={() => setWebLinkOpen(false)} /> : null}
    {shapesOpen ? (
      <div
        role="dialog"
        aria-label="Shape library"
        className="pointer-events-auto absolute left-16 top-1/2 z-30 -translate-y-1/2 rounded-xl border border-border bg-popover p-3 shadow-lg max-md:inset-x-2 max-md:bottom-36 max-md:left-2 max-md:top-auto max-md:translate-y-0"
        onKeyDown={(e) => {
          if (e.key === "Escape") setShapesOpen(false);
        }}
      >
        <ShapePicker
          onPick={(shape) => {
            const center = getViewportCenterWorld();
            addNodeAt("shape", center.x, center.y, { shape });
            setShapesOpen(false);
          }}
        />
      </div>
    ) : null}
    {docsOpen ? <DocTemplateMenu onPick={(seed) => insertTypedNode("markdown", seed)} onClose={() => setDocsOpen(false)} /> : null}
    <Flyout label="Add to board" open={menu === "add"} onClose={() => setMenu(null)}>
      {(
        [
          { kind: "table", icon: Table2, label: "Add table", text: "Table" },
          { kind: "markdown", icon: FileText, label: "Add markdown / Mermaid", text: "Doc / Mermaid" },
          { kind: "kanban", icon: Columns3, label: "Add kanban from issues", text: "Kanban" },
          { kind: "timeline", icon: CalendarRange, label: "Add timeline from issues", text: "Timeline" },
          { kind: "flow", icon: Workflow, label: "Add flow", text: "Flow" },
          ...(showEngage
            ? ([{ kind: "poll", icon: Vote, label: "Add poll", text: "Poll" }, { kind: "timer", icon: Timer, label: "Add timer", text: "Timer" }] as const)
            : []),
        ] as const
      ).map(({ kind, icon: Icon, label, text }) => (
        <button
          key={kind}
          type="button"
          title={label}
          aria-label={label}
          onClick={() => {
            insertTypedNode(kind);
            setMenu(null);
          }}
          className={cn(MENU_ITEM, RAIL_IDLE)}
        >
          <Icon className="size-4 shrink-0" />
          <span className="truncate">{text}</span>
        </button>
      ))}
        <button
          type="button"
          title="Shape library: flowchart, BPMN, UML, ERD"
          aria-label="Shape library"
          onClick={() => pick(() => setShapesOpen(true))}
          className={cn(MENU_ITEM, RAIL_IDLE)}
        >
          <Shapes className="size-4 shrink-0" />
          <span className="truncate">Shape library</span>
        </button>
        <button
          type="button"
          title="Add a doc from a template"
          aria-label="Doc templates"
          onClick={() => pick(() => setDocsOpen(true))}
          className={cn(MENU_ITEM, RAIL_IDLE)}
        >
          <BookText className="size-4 shrink-0" />
          <span className="truncate">Doc template</span>
        </button>
        <button
          type="button"
          title="Add web link or YouTube video"
          aria-label="Add web link"
          onClick={() => pick(() => setWebLinkOpen(true))}
          className={cn(MENU_ITEM, RAIL_IDLE)}
        >
          <Globe className="size-4 shrink-0" />
          <span className="truncate">Web link</span>
        </button>
        <FileUploadButton c={c} text="File or image" className={cn(MENU_ITEM, RAIL_IDLE)} onPick={() => setMenu(null)} />
        <button
          type="button"
          title="Add live issue, agent, project or goal card"
          aria-label="Add live card"
          aria-pressed={insertPanelOpen}
          onClick={() => pick(() => { setInsertPanelOpen((o) => !o); setNotesDrawerOpen(false); })}
          className={cn(MENU_ITEM, insertPanelOpen ? RAIL_ACTIVE : RAIL_IDLE)}
        >
          <Link2 className="size-4 shrink-0" />
          <span className="truncate">Live card</span>
        </button>
    </Flyout>
    <Flyout label="Panels" open={menu === "panels"} onClose={() => setMenu(null)}>
        <button
          type="button"
          title="Drop Personal Notes onto board (P)"
          aria-label="Personal Notes drawer"
          aria-pressed={notesDrawerOpen}
          onClick={() => pick(() => { setNotesDrawerOpen((o) => !o); setInsertPanelOpen(false); })}
          className={cn(MENU_ITEM, notesDrawerOpen ? RAIL_ACTIVE : RAIL_IDLE)}
        >
          <NotebookPen className="size-4 shrink-0" />
          <span className="truncate">Personal notes</span>
        </button>
        <button
          type="button"
          title="Outline (O)"
          aria-label="Outline"
          aria-pressed={outlineOpen}
          onClick={() => pick(() => setOutlineOpen((o) => !o))}
          className={cn(MENU_ITEM, outlineOpen ? RAIL_ACTIVE : RAIL_IDLE)}
        >
          <ListTree className="size-4 shrink-0" />
          <span className="truncate">Outline</span>
        </button>
        <button
          type="button"
          title="Slides"
          aria-label="Slides"
          aria-pressed={slidesOpen}
          onClick={() => pick(() => setSlidesOpen((o) => !o))}
          className={cn(MENU_ITEM, slidesOpen ? RAIL_ACTIVE : RAIL_IDLE)}
        >
          <Presentation className="size-4 shrink-0" />
          <span className="truncate">Slides</span>
        </button>
        <button
          type="button"
          title="Keyboard shortcuts (?)"
          aria-label="Keyboard shortcuts"
          onClick={() => pick(() => setCheatSheetOpen(true))}
          className={cn(MENU_ITEM, RAIL_IDLE, "max-md:hidden")}
        >
          <Keyboard className="size-4 shrink-0" />
          <span className="truncate">Shortcuts</span>
        </button>
    </Flyout>
    <div
      role="toolbar"
      aria-label="Canvas tools"
      data-testid="planning-canvas-tool-rail"
      className={cn(
        "pointer-events-auto absolute left-3 top-1/2 z-30 flex -translate-y-1/2 flex-col gap-1 rounded-xl border border-border bg-popover/95 p-1.5 shadow-lg backdrop-blur-xs md:max-h-5/6 md:overflow-y-auto",
        "max-md:inset-x-0 max-md:bottom-0 max-md:left-0 max-md:top-auto max-md:translate-y-0 max-md:flex-row max-md:items-center max-md:overflow-x-auto max-md:rounded-b-none max-md:border-x-0 max-md:border-b-0 max-md:pb-3",
      )}
    >
      {(
        [
          { id: "select", icon: MousePointer2, label: "Select (V)" },
          { id: "hand", icon: Hand, label: "Pan (H / Space)" },
          { id: "sticky", icon: StickyNote, label: "Sticky Note (N)" },
          { id: "frame", icon: Frame, label: "Frame / Section (F)" },
          { id: "shape", icon: Shapes, label: "Shape (S)" },
          { id: "text", icon: Type, label: "Text (T)" },
          { id: "connect", icon: ArrowRight, label: "Connector Arrow (L)" },
          { id: "pen", icon: Pen, label: "Freehand Pen (D)" },
          { id: "comment", icon: MessageSquare, label: "Comment (C)" },
        ] as const
      ).map((item) => {
        const Icon = item.icon;
        const active = tool === item.id;
        return (
          <button
            key={item.id}
            type="button"
            title={item.label}
            aria-label={item.label}
            aria-pressed={active}
            onClick={() => {
              setTool(item.id);
              setConnectFromId(null);
              setMenu(null);
              closePopovers();
            }}
            className={cn(RAIL_BUTTON, active ? RAIL_ACTIVE : RAIL_IDLE)}
          >
            <Icon className="size-4" />
          </button>
        );
      })}
      <div className="my-0.5 h-px bg-border max-md:mx-0.5 max-md:h-6 max-md:w-px max-md:shrink-0" />
      {(
        [
          { id: "add", icon: Plus, label: "Add to board" },
          { id: "panels", icon: PanelsTopLeft, label: "Panels" },
        ] as const
      ).map(({ id, icon: Icon, label }) => (
        <button
          key={id}
          type="button"
          title={label}
          aria-label={label}
          aria-expanded={menu === id}
          onClick={() => {
            closePopovers();
            setMenu((m) => (m === id ? null : id));
          }}
          className={cn(RAIL_BUTTON, menu === id ? RAIL_ACTIVE : RAIL_IDLE)}
        >
          <Icon className="size-4" />
        </button>
      ))}
    </div>
    </>
  );
}
