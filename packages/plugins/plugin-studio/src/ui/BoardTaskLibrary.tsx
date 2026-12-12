/**
 * Studio library tab inside the task side panel (`taskSidePanelTab` slot).
 * Mirrors the Canvas Studio Library panel (client selector, From Drive import,
 * visual 2-column thumbnail grid for images & videos) and lets the user insert
 * any Studio asset straight into the task's chat composer as a reference chip.
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { usePluginData, type PluginTaskSidePanelTabProps } from "@paperclipai/plugin-sdk/ui";
import { AccessGate, errorText, tokens, useAccess } from "@partnersinbiz/pib-plugin-ui";
import { STUDIO_ASSET_CARD, STUDIO_PLUGIN_KEY } from "../plugin-key.js";
import { useAccessMe, useStudioAction } from "./action.js";
import { BoardCardView } from "./BoardCard.js";
import { FromDrive } from "./FromDrive.js";
import { usePreviewUrls } from "./previews.js";
import type { CardState } from "./board-sign.js";

const panel: CSSProperties = { display: "flex", flexDirection: "column", gap: 10, padding: 12, minWidth: 0, color: tokens.fg, fontSize: 13 };
const muted: CSSProperties = { fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" };
const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 };
const tile: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 };
const button: CSSProperties = {
  width: "100%",
  minWidth: 0,
  padding: "4px 6px",
  fontSize: 12,
  borderRadius: 8,
  border: `1px solid ${tokens.border}`,
  background: tokens.secondary,
  color: tokens.secondaryFg,
  cursor: "pointer",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};
const field: CSSProperties = {
  width: "100%",
  minWidth: 0,
  padding: "5px 8px",
  fontSize: 12,
  borderRadius: 8,
  border: `1px solid ${tokens.border}`,
  background: tokens.secondary,
  color: tokens.fg,
};
const pill = (active: boolean): CSSProperties => ({
  padding: "3px 8px",
  fontSize: 11,
  fontWeight: active ? 600 : 400,
  borderRadius: 999,
  border: `1px solid ${tokens.border}`,
  background: active ? tokens.fg : tokens.secondary,
  color: active ? tokens.bg : tokens.secondaryFg,
  cursor: "pointer",
});

interface TaskLibraryAsset {
  id: string;
  name: string;
  kind: "image" | "video" | "audio";
  status: string;
  prompt?: string | null;
  client?: { name?: string | null } | null;
}

interface AssetsReply {
  assets: TaskLibraryAsset[];
}

interface ClientSummaryRow {
  scopeKey: string;
  name: string;
}

interface ClientSummariesReply {
  clients: ClientSummaryRow[];
}

export function studioAssetMentionMarkdown(asset: Pick<TaskLibraryAsset, "id" | "name">): string {
  const safeLabel = (asset.name || "Untitled asset").replace(/[\r\n]+/g, " ").replace(/[[\]]/g, "").trim() || "Untitled asset";
  const appHref = `/studio?asset=${encodeURIComponent(asset.id)}`;
  const href = `entity://${encodeURIComponent(STUDIO_PLUGIN_KEY)}/${encodeURIComponent(STUDIO_ASSET_CARD)}/${encodeURIComponent(asset.id)}?href=${encodeURIComponent(appHref)}`;
  return `[@asset:${safeLabel}](${href}) `;
}

function StudioTaskLibraryBody(props: PluginTaskSidePanelTabProps) {
  const companyId = props.context.companyId ?? "";
  const [client, setClient] = useState<string>("own");
  const [kindFilter, setKindFilter] = useState<"" | "image" | "video">("");
  const [search, setSearch] = useState("");
  const [version, setVersion] = useState(0);
  const [addedId, setAddedId] = useState<string | null>(null);
  const [canGenerate, setCanGenerate] = useState(false);
  const meAction = useStudioAction("me");

  useEffect(() => {
    meAction({})
      .then((out) => setCanGenerate((out as { canGenerate?: unknown } | null)?.canGenerate === true))
      .catch(() => setCanGenerate(false));
  }, [meAction]);

  const summaries = usePluginData<ClientSummariesReply>("client-summaries", { companyId, v: version });
  const assetsQuery = usePluginData<AssetsReply>("assets", {
    companyId,
    client: client === "__all__" ? "" : client,
    kind: kindFilter || undefined,
    limit: 60,
    v: version,
  });

  const clients = summaries.data?.clients ?? [];
  const allAssets = useMemo(
    () => (assetsQuery.data?.assets ?? []).filter((asset) => asset.kind === "image" || asset.kind === "video"),
    [assetsQuery.data?.assets],
  );
  const needle = search.trim().toLowerCase();
  const visibleAssets = useMemo(
    () =>
      allAssets.filter(
        (asset) =>
          !needle
          || asset.name.toLowerCase().includes(needle)
          || (asset.prompt ?? "").toLowerCase().includes(needle)
          || (asset.client?.name ?? "").toLowerCase().includes(needle),
      ),
    [allAssets, needle],
  );

  const previewIds = useMemo(() => visibleAssets.map((item) => item.id), [visibleAssets]);
  const { urls, error: previewError } = usePreviewUrls(companyId, previewIds);

  const handleAdd = (asset: TaskLibraryAsset) => {
    const markdown = studioAssetMentionMarkdown(asset);
    props.onInsertToChat?.(markdown);
    setAddedId(asset.id);
    window.setTimeout(() => {
      setAddedId((current) => (current === asset.id ? null : current));
    }, 1500);
  };

  const driveClient = canGenerate && client !== "__all__" ? client : null;

  return (
    <section aria-label="Studio library" data-testid="studio-task-library" style={panel}>
      <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
        <strong style={{ fontSize: 13, fontWeight: 600 }}>Studio library</strong>
        <span style={muted}>Pick Studio images or videos to add into this chat.</span>
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
        <span style={muted}>Client</span>
        <select
          style={field}
          value={client}
          aria-label="Client"
          onChange={(event) => setClient(event.target.value)}
        >
          <option value="own">Own work</option>
          <option value="__all__">All clients &amp; own work</option>
          {clients.map((item) => (
            <option key={item.scopeKey} value={item.scopeKey}>
              {item.name}
            </option>
          ))}
        </select>
      </label>

      {driveClient ? (
        <FromDrive
          companyId={companyId}
          client={driveClient}
          variant="panel"
          small
          onImported={() => setVersion((n) => n + 1)}
        />
      ) : null}

      <input
        type="search"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Search Studio files…"
        aria-label="Search Studio files"
        style={field}
      />

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }} role="group" aria-label="Asset type">
        <button type="button" style={pill(kindFilter === "")} onClick={() => setKindFilter("")}>All</button>
        <button type="button" style={pill(kindFilter === "image")} onClick={() => setKindFilter("image")}>Images</button>
        <button type="button" style={pill(kindFilter === "video")} onClick={() => setKindFilter("video")}>Videos</button>
      </div>

      {previewError ? <p role="status" style={muted}>{previewError}</p> : null}

      {assetsQuery.loading ? (
        <p style={muted}>Loading Studio files…</p>
      ) : assetsQuery.error ? (
        <p role="alert" style={{ ...muted, color: tokens.destructive }}>{errorText(assetsQuery.error)}</p>
      ) : visibleAssets.length === 0 ? (
        <p style={muted}>No Studio images or videos match this filter yet.</p>
      ) : (
        <div style={grid}>
          {visibleAssets.map((item) => {
            const url = urls[item.id];
            const cardState: CardState = url
              ? {
                  state: "ready",
                  url,
                  name: item.name,
                  kind: item.kind === "video" ? "video" : "image",
                  mime: item.kind === "video" ? "video/mp4" : "image/png",
                  altText: item.name,
                  expiresAt: Date.now() + 240_000,
                }
              : { state: "loading" };
            const justAdded = addedId === item.id;
            return (
              <div key={item.id} style={tile} data-studio-task-library-item={item.id}>
                <div style={{ aspectRatio: "4 / 3", minWidth: 0 }}>
                  <BoardCardView state={cardState} />
                </div>
                <button
                  type="button"
                  style={button}
                  disabled={!props.onInsertToChat}
                  onClick={() => handleAdd(item)}
                  aria-label={`Add ${item.name} to chat`}
                  title={`Add ${item.name} to chat`}
                >
                  {justAdded ? "Added to chat" : "Add to chat"}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function StudioTaskLibrary(props: PluginTaskSidePanelTabProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="widget">
      <StudioTaskLibraryBody {...props} />
    </AccessGate>
  );
}
