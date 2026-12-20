import { useQuery, useQueryClient } from "@tanstack/react-query";
import { planningCanvasThemeApi } from "@/api/planning-canvas-theme";
import { PaletteEditor } from "@/components/planning-canvas/panels/theme/PaletteEditor";
import { validCanvasTheme } from "@/lib/planning-canvas-theme";

/** Company settings: the palette boards without their own theme fall back to. Owner or admin writes; the server decides. */
export function CompanyPaletteSection({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const key = ["planning-canvas-palette", companyId] as const;
  const { data, isError } = useQuery({ queryKey: key, queryFn: () => planningCanvasThemeApi.getPalette(companyId) });
  const theme = validCanvasTheme(data?.theme);
  return (
    <div className="space-y-4" data-testid="company-canvas-palette">
      <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Planning Canvas palette</div>
      <div className="min-w-0 rounded-md border border-border px-4 py-4">
        <p className="mb-3 text-xs text-muted-foreground">
          The colours boards use when they have no theme of their own. Agents read the same palette in a board's Markdown.
        </p>
        {isError ? (
          <p role="alert" className="text-xs text-destructive">Could not load the palette.</p>
        ) : data ? (
          <PaletteEditor
            key={JSON.stringify(theme)}
            label="Company"
            theme={theme}
            onSave={async (next) => {
              const written = await planningCanvasThemeApi.putPalette(companyId, next);
              queryClient.setQueryData(key, written);
            }}
            onReset={async () => {
              const written = await planningCanvasThemeApi.putPalette(companyId, {});
              queryClient.setQueryData(key, written);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
