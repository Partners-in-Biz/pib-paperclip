import type { PluginDetailTabProps, PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import { useHostLocation } from "@paperclipai/plugin-sdk/ui";
import { AccessGate, EmptyState, tokens, useAccess } from "@partnersinbiz/pib-plugin-ui";
import { useAccessMe } from "./actions.js";
import { LiveStage } from "./stage.js";

/** The task's Live tab: the Stage for the task it sits on. */
export function LiveTaskCard(props: PluginDetailTabProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="widget">
      <LiveStage issueId={props.context.entityId} companyId={props.context.companyId} />
    </AccessGate>
  );
}

/** The Stage page, for one task: `/live?issueId=<id>`. */
export function LiveStagePage(props: PluginPageProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  const issueId = new URLSearchParams(useHostLocation().search).get("issueId");
  return (
    <AccessGate state={access} kind="page">
      <main aria-label="Live Stage" style={{ display: "grid", gap: 12, minWidth: 0, gridTemplateColumns: "minmax(0, 1fr)" }}>
        <h1 style={{ margin: 0, fontSize: 18, color: tokens.fg }}>Live Stage</h1>
        {issueId ? <LiveStage issueId={issueId} companyId={props.context.companyId} /> : <EmptyState title="Pick a task" description="Open a task and use its Live tab, or add ?issueId=<task id> to this address." compact />}
      </main>
    </AccessGate>
  );
}
