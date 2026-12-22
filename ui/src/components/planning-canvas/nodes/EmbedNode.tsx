import { memo, useMemo } from "react";
import type { PlanningCanvasEmbedData } from "@paperclipai/shared";
import { PluginSlotMount, usePluginSlots } from "@/plugins/slots";
import { useCompany } from "@/context/CompanyContext";
import { useMemberRestrictionGate } from "@/hooks/useMemberRestrictionGate";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";
import { PlaceholderCard } from "@/components/planning-canvas/nodes/node-renderers";
import { RefLoading, RefNoAccess } from "@/components/planning-canvas/nodes/RefCard";
import { useCanvasPluginProps } from "@/components/planning-canvas/nodes/useCanvasPluginProps";

/**
 * An embed node: the card of a plugin's `canvasNode` slot. Whether it can be drawn depends only on
 * the installed plugin list (plugin key and slot id), never on `props`. Without the plugin the node
 * is the placeholder card; it still moves, resizes and deletes. The plugin receives `props` as data
 * to draw as text; the host mounts no iframe and no raw HTML.
 *
 * A restricted member under `enforce` gets an empty plugin list (the route table closes it), so a
 * slot he cannot see is not "not installed" for him: he gets the same "No access" card as any other
 * card he may not read (plan E, A2b refusal mapping), and nothing about the plugin is shown.
 */
export const EmbedNode = memo(function EmbedNode({ nodeKey, data, isSelected }: { nodeKey: string; data: PlanningCanvasEmbedData; isSelected: boolean }) {
  const c = useLatestCanvas().current;
  // Plugin links (`useHostNavigation`) need the prefix: without it they open "Organization not found".
  const companyPrefix = useCompany().selectedCompany?.issuePrefix ?? null;
  const { slots } = usePluginSlots({ slotTypes: ["canvasNode"], companyId: c.selectedCompanyId });
  const gate = useMemberRestrictionGate(c.selectedCompanyId);
  const slot = useMemo(() => slots.find((s) => s.pluginKey === data.plugin && s.id === data.type), [slots, data.plugin, data.type]);
  const board = useCanvasPluginProps(c, isSelected ? [nodeKey] : []);

  if (!slot) {
    if (gate.enforced) {
      return (
        <div data-canvas-placeholder="embed-no-access" className="flex h-full items-center justify-center px-3 text-center">
          <RefNoAccess />
        </div>
      );
    }
    // `closed` without `enforced` means the session is still loading: "not installed" would be a guess.
    if (gate.closed) {
      return (
        <div data-canvas-placeholder="embed-loading" className="flex h-full items-center justify-center px-3 text-center">
          <RefLoading />
        </div>
      );
    }
    return <PlaceholderCard kind="embed" label="Plugin not installed" />;
  }
  return (
    <div className="h-full min-w-0 overflow-hidden rounded-xl" data-canvas-embed={data.plugin}>
      <PluginSlotMount
        slot={slot}
        context={{ companyId: c.selectedCompanyId, companyPrefix, projectId: board.boardProjectId, entityId: board.boardId }}
        componentProps={{ ...board, nodeKey, assetId: data.assetId ?? null, props: data.props }}
        fallback={<PlaceholderCard kind="embed" label="Plugin not installed" />}
      />
    </div>
  );
});
