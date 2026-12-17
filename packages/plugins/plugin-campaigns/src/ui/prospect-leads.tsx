/**
 * SPIKE W1-02 (PAR-20817, never merged): a Campaigns page runs `partnersinbiz.prospecting`'s `prospecting.leads` page
 * action over the host's plugin-action route (the same `runCrmAction` that "Add people" uses for the CRM) and renders it.
 * W1-20 builds the real Leads tab on this call.
 */
import { useEffect, useState } from "react";
import { runCrmAction, type CrmCall } from "./add-people.js";

export const PROSPECTING_PLUGIN = "partnersinbiz.prospecting";
export const PROSPECT_LEADS_CALL: CrmCall = { plugin: PROSPECTING_PLUGIN, action: "prospecting.leads", params: {} };

export interface ProspectLead { id: string; name: string; email: string; inCrm: boolean; suppressed: boolean }

export function ProspectLeadsSpike({ companyId, run = runCrmAction }: { companyId: string; run?: typeof runCrmAction }) {
  const [leads, setLeads] = useState<ProspectLead[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    run(companyId, PROSPECT_LEADS_CALL)
      .then((data) => { if (live) setLeads(((data as { leads?: ProspectLead[] })?.leads) ?? []); })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [companyId, run]);
  if (error) return <p role="alert">Leads could not load: {error}</p>;
  if (!leads) return <p>Loading leads…</p>;
  return (
    <table aria-label="Leads">
      <tbody>
        {leads.map((lead) => (
          <tr key={lead.id} data-lead={lead.id}>
            <td>{lead.name}</td>
            <td>{lead.email}</td>
            <td>{lead.inCrm ? "In CRM" : "New"}</td>
            <td>{lead.suppressed ? "Suppressed" : "OK"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
