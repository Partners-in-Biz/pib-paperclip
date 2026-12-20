import type { PlanningCanvasBlueprint, PlanningCanvasTemplateSummary } from "@paperclipai/shared";

/** The chips of the gallery (plan PAR-14257 D 7b, D 18). `all` is the unfiltered view; `template` is saved templates, mine and company. */
export type GalleryFilter = "all" | "blueprint" | "playbook" | "workshop" | "wireframe" | "template";

export const GALLERY_FILTERS: ReadonlyArray<{ id: GalleryFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "blueprint", label: "Blueprints" },
  { id: "playbook", label: "Playbooks" },
  { id: "workshop", label: "Workshops" },
  { id: "wireframe", label: "Wireframes" },
  { id: "template", label: "Templates" },
];

export type GalleryEntry =
  | { id: string; kind: "blueprint"; name: string; description: string; tags: string[]; blueprint: PlanningCanvasBlueprint }
  | { id: string; kind: "mine" | "company"; name: string; description: string; tags: string[]; template: PlanningCanvasTemplateSummary };

/** One list for the built-in blueprints and the saved templates. Ids are prefixed so the two never clash. */
export function buildGalleryEntries(
  blueprints: readonly PlanningCanvasBlueprint[],
  templates: readonly PlanningCanvasTemplateSummary[],
): GalleryEntry[] {
  return [
    ...blueprints.map((blueprint): GalleryEntry => ({
      id: `blueprint:${blueprint.id}`,
      kind: "blueprint",
      name: blueprint.title,
      description: blueprint.description,
      tags: [],
      blueprint,
    })),
    ...templates.map((template): GalleryEntry => ({
      id: `template:${template.id}`,
      kind: template.scope === "company" ? "company" : "mine",
      name: template.name,
      description: template.description,
      tags: template.tags,
      template,
    })),
  ];
}

function matchesFilter(entry: GalleryEntry, filter: GalleryFilter): boolean {
  if (filter === "all") return true;
  if (filter === "template") return entry.kind !== "blueprint";
  return entry.kind === "blueprint" && entry.blueprint.category === filter;
}

/** Chip first, then every whitespace-separated word of the query must appear in the name, description or a tag. */
export function filterGalleryEntries(entries: readonly GalleryEntry[], filter: GalleryFilter, query: string): GalleryEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((entry) => {
    if (!matchesFilter(entry, filter)) return false;
    if (words.length === 0) return true;
    const haystack = [entry.name, entry.description, ...entry.tags].join("\n").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}
