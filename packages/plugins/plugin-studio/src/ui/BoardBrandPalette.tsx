/**
 * Studio's brand colours panel on a Planning Canvas board (PAR-21341; plan PAR-14257 D 8a). It reads the board's
 * client colours ("board-brand-palette"; core resolves the board, the browser's ids are not trusted), shows them with
 * the fixed token mapping and a preview, and "Apply" sets the board theme through the host's `setBoardTheme`, which
 * runs as the viewer and closes over the open board. Hidden below edit and when the host passes no `setBoardTheme`.
 */
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import type { PluginCanvasPanelProps } from "@paperclipai/plugin-sdk/ui";
import { errorText, tokens } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";
import { boardScopeOf } from "./board-client.js";
import { PALETTE_MAPPING, paletteReplyFrom, paletteTheme, showPalettePanel, type PaletteReply } from "./board-palette.js";

const panel: CSSProperties = { display: "flex", flexDirection: "column", gap: 8, padding: 12, minWidth: 0, color: tokens.fg, fontSize: 13, borderTop: `1px solid ${tokens.border}` };
const muted: CSSProperties = { fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" };
const row: CSSProperties = { display: "grid", gridTemplateColumns: "20px minmax(0, 1fr) auto", alignItems: "center", gap: 8, minWidth: 0 };
const swatch = (hex: string | null): CSSProperties => ({ width: 20, height: 20, borderRadius: 4, border: `1px solid ${tokens.border}`, background: hex ?? "transparent" });
const preview: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 };
const note = (hex: string): CSSProperties => ({ minWidth: 0, height: 28, borderRadius: 6, background: hex, border: `1px solid ${tokens.border}` });
const button: CSSProperties = { width: "100%", minWidth: 0, padding: "4px 6px", fontSize: 12, borderRadius: 8, border: `1px solid ${tokens.border}`, background: tokens.primary, color: tokens.primaryFg, cursor: "pointer" };
const ellipsis: CSSProperties = { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 };

export type PaletteLoad = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; reply: PaletteReply };

/** The panel body for one load state. Exported for the render harness. */
export function BrandPaletteView({ load, applying, message, onApply }: {
  load: PaletteLoad;
  applying: boolean;
  message: string | null;
  onApply: () => void;
}) {
  return (
    <section style={panel} aria-label="Brand colours" data-testid="studio-brand-palette">
      <div style={{ fontWeight: 600, ...ellipsis }}>Brand colours</div>
      {load.status === "loading" ? <div style={muted}>Loading the client's colours…</div> : null}
      {load.status === "error" ? <div style={muted} role="alert">{load.message}</div> : null}
      {load.status === "ready" && load.reply.status === "no_client" ? (
        <div style={muted}>No client: this board isn't shared with a client's project, so there are no brand colours.</div>
      ) : null}
      {load.status === "ready" && load.reply.status === "empty" ? (
        <div style={muted}>No brand colours{load.reply.clientName ? ` for ${load.reply.clientName}` : ""}. Add them on the client's CRM page.</div>
      ) : null}
      {load.status === "ready" && load.reply.status === "ok" ? (
        <>
          {load.reply.clientName ? <div style={{ ...muted, ...ellipsis }} title={load.reply.clientName}>{load.reply.clientName}</div> : null}
          {PALETTE_MAPPING.map(({ role, label, token }) => (
            <div key={role} style={row}>
              <span style={swatch(load.reply.colors[role])} aria-hidden="true" />
              <span style={ellipsis}>{label} {load.reply.colors[role] ?? "not set"}</span>
              <span style={muted}>→ {token}</span>
            </div>
          ))}
          <div style={preview} aria-label="Preview">
            {PALETTE_MAPPING.flatMap(({ role, token }) => {
              const hex = load.reply.colors[role];
              return hex ? [<div key={token} style={note(hex)} title={`${token} ${hex}`} />] : [];
            })}
          </div>
          <button type="button" style={{ ...button, opacity: applying ? 0.6 : 1 }} disabled={applying} onClick={onApply}>
            {applying ? "Applying…" : "Apply to board"}
          </button>
          <div style={muted}>To change the mapping or undo, use the board's theme settings.</div>
        </>
      ) : null}
      {message ? <div style={muted} role="status">{message}</div> : null}
    </section>
  );
}

function StudioBrandPaletteBody(props: PluginCanvasPanelProps) {
  const companyId = props.context?.companyId ?? null;
  const boardId = props.boardId ?? null;
  const read = useStudioAction("board-brand-palette");
  const [load, setLoad] = useState<PaletteLoad>({ status: "loading" });
  const [applying, setApplying] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!companyId || !boardId) return;
    let live = true;
    setLoad({ status: "loading" });
    read({ companyId, boardScope: boardScopeOf(props.boardProjectId ?? null, boardId) })
      .then((out) => live && setLoad({ status: "ready", reply: paletteReplyFrom(out) }))
      .catch((error) => live && setLoad({ status: "error", message: `Couldn't load the brand colours. ${errorText(error)}` }));
    return () => { live = false; };
  }, [read, companyId, boardId, props.boardProjectId]);

  const setBoardTheme = props.setBoardTheme;
  const onApply = useCallback(async () => {
    if (load.status !== "ready" || !setBoardTheme) return;
    const theme = paletteTheme(load.reply);
    if (!theme) return;
    setApplying(true);
    setMessage(null);
    try {
      await setBoardTheme(theme);
      setMessage("Applied to this board.");
    } catch (error) {
      setMessage(`Couldn't apply the colours. ${errorText(error)}`);
    } finally {
      setApplying(false);
    }
  }, [load, setBoardTheme]);

  return <BrandPaletteView load={load} applying={applying} message={message} onApply={() => void onApply()} />;
}

/** Hidden below edit and without `setBoardTheme`: the body (and its read) never mounts then. */
export function StudioBrandPalette(props: PluginCanvasPanelProps) {
  if (!showPalettePanel(props.accessLevel, props.setBoardTheme)) return null;
  return <StudioBrandPaletteBody {...props} />;
}
