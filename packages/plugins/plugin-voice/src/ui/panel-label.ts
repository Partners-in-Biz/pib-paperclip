/** Status lines of the live voice panel that carry a live count (PAR-15051 M1). */

/** Direct, after a turn is posted and before its reply is read: `<agent> is thinking… N s`, counting up. */
export function thinkingLabel(agentName: string, since: number | null, now = Date.now()): string {
  return since === null ? `${agentName} is thinking…` : `${agentName} is thinking… ${Math.max(0, Math.floor((now - since) / 1000))} s`;
}
