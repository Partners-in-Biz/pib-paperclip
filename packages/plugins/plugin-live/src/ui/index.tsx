import type { PluginDetailTabProps, PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import { AccessGate, useAccess } from "@partnersinbiz/pib-plugin-ui";
import { useAccessMe } from "./actions.js";

// T6a scaffold: placeholders behind the access gate. T7 builds the task card and the Stage per mock B.

export function LiveTaskCard(props: PluginDetailTabProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="widget">
      <section aria-label="Live preview">Live preview is not available yet.</section>
    </AccessGate>
  );
}

export function LiveStagePage(props: PluginPageProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="page">
      <main aria-label="Live Stage">Live Stage is not available yet.</main>
    </AccessGate>
  );
}
