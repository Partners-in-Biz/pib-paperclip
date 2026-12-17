import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PlanningCanvasSidekick } from "@paperclipai/shared";
import { planningCanvasSidekicksApi } from "@/api/planning-canvas-sidekicks";
import { Button } from "@/components/ui/button";
import { SidekickManager } from "@/components/planning-canvas/panels/sidekicks/SidekickManager";
import { useCanSaveCompanyTemplate } from "@/components/planning-canvas/panels/templates/SaveTemplateDialog";

export const SIDEKICKS_QUERY_KEY = (companyId: string) => ["planning-canvas-sidekicks", companyId] as const;

/** The sidekicks of the company: built-ins first, then presets. A failed load leaves chat working without presets. */
export function useSidekicks(companyId: string | null) {
  const query = useQuery({
    queryKey: SIDEKICKS_QUERY_KEY(companyId ?? ""),
    queryFn: () => planningCanvasSidekicksApi.list(companyId!),
    enabled: Boolean(companyId),
  });
  return query.data?.sidekicks ?? [];
}

/**
 * Sidekick picker (PAR-19776; plan D 17): one optional preset per message. Names and instructions are plain text
 * (React escapes them; never markdown). "Manage" is for company owners and admins only.
 */
export function SidekickPicker({
  companyId,
  value,
  onChange,
}: {
  companyId: string;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const sidekicks = useSidekicks(companyId);
  const isAdmin = useCanSaveCompanyTemplate(companyId, true);
  const [managing, setManaging] = useState(false);
  const builtIns = sidekicks.filter((s) => s.builtIn);
  const presets = sidekicks.filter((s) => !s.builtIn);
  const selected = sidekicks.find((s) => s.id === value);

  const option = (s: PlanningCanvasSidekick) => (
    <option key={s.id} value={s.id}>
      {s.name}
    </option>
  );

  return (
    <div data-testid="canvas-sidekick-picker" className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2 max-md:w-60 max-md:shrink-0 max-md:border-b-0">
      <select
        aria-label="Sidekick"
        value={selected ? selected.id : ""}
        onChange={(e) => onChange(e.target.value || null)}
        className={`min-w-0 flex-1 truncate rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11`}
      >
        <option value="">No sidekick</option>
        {builtIns.length > 0 ? <optgroup label="Built-in">{builtIns.map(option)}</optgroup> : null}
        {presets.length > 0 ? <optgroup label="Company">{presets.map(option)}</optgroup> : null}
      </select>
      {isAdmin ? (
        <Button type="button" size="sm" variant="outline" className={`shrink-0 max-md:h-11`} onClick={() => setManaging(true)}>
          Manage
        </Button>
      ) : null}
      {managing ? <SidekickManager companyId={companyId} open onOpenChange={setManaging} /> : null}
    </div>
  );
}
