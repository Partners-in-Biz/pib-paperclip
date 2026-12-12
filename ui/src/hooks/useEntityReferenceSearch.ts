import { useContext, useEffect, useMemo, useState } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import {
  CANVAS_CARDS_LIMITS,
  CANVAS_CARDS_SEARCH_ACTION,
  buildArtifactMentionHref,
  buildCanvasMentionHref,
  buildDocMentionHref,
  buildEntityMentionHref,
  buildNoteMentionHref,
  canvasCardsSearchResultSchema,
  normalizeEntityMentionPrefix,
  type ArtifactMentionSource,
  type CompanyArtifactMediaKind,
} from "@paperclipai/shared";
import {
  Building2,
  Clapperboard,
  FileText,
  Film,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Mail,
  Megaphone,
  MessageSquare,
  Package,
  Receipt,
  StickyNote,
  User,
  type LucideIcon,
} from "lucide-react";
import { artifactsApi } from "@/api/artifacts";
import { personalNotesApi } from "@/api/personalNotes";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { pluginsApi } from "@/api/plugins";
import { useOptionalCompany } from "@/context/CompanyContext";
import { usePluginSlots } from "@/plugins/slots";
import { queryKeys } from "@/lib/queryKeys";

export interface ReferenceCategory {
  /** Short prefix used in `@prefix:query`, e.g. `"canvas"`, `"note"`, `"asset"`, `"studio"`, `"company"`, `"contact"`. */
  prefix: string;
  /** Plural display name, e.g. `"Canvases"`, `"Studio assets"`, `"Companies"`. */
  label: string;
  /** Singular badge label, e.g. `"Canvas"`, `"Asset"`, `"Company"`. */
  singular: string;
  /** All prefix aliases accepted before `:` (lowercase). */
  aliases: string[];
  source:
    | { kind: "canvas" }
    | { kind: "note" }
    | { kind: "doc" }
    | { kind: "artifact" }
    | { kind: "plugin"; pluginId: string; pluginKey: string; slotId: string; entityKind: string };
}

export interface ReferenceItemOption {
  id: string;
  kind: "canvas" | "note" | "doc" | "artifact" | "entity";
  prefix: string;
  title: string;
  subtitle?: string | null;
  status?: string | null;
  canvasId?: string;
  noteId?: string;
  documentId?: string;
  artifactSource?: ArtifactMentionSource;
  artifactId?: string;
  pluginKey?: string;
  entityKind?: string;
  entityId?: string;
  href?: string | null;
}

const KNOWN_CATEGORY_META: Record<string, { label: string; singular: string; aliases: string[] }> = {
  canvas: { label: "Canvases", singular: "Canvas", aliases: ["canvas", "canvases", "board", "boards"] },
  note: { label: "Notes", singular: "Note", aliases: ["note", "notes"] },
  doc: { label: "Documents", singular: "Document", aliases: ["doc", "docs", "document", "documents", "plan", "plans"] },
  artifact: { label: "Artifacts", singular: "Artifact", aliases: ["artifact", "artifacts", "file", "files", "deliverable", "deliverables"] },
  asset: { label: "Studio assets", singular: "Asset", aliases: ["asset", "assets", "media"] },
  studio: { label: "Studios", singular: "Studio", aliases: ["studio", "studios", "studio-canvas"] },
  edit: { label: "Video edits", singular: "Video edit", aliases: ["edit", "edits", "video", "video-edit"] },
  company: { label: "Companies", singular: "Company", aliases: ["company", "companies", "client", "clients"] },
  contact: { label: "Contacts", singular: "Contact", aliases: ["contact", "contacts", "person", "people"] },
  campaign: { label: "Campaigns", singular: "Campaign", aliases: ["campaign", "campaigns"] },
  invoice: { label: "Invoices", singular: "Invoice", aliases: ["invoice", "invoices"] },
  post: { label: "Social posts", singular: "Post", aliases: ["post", "posts", "social"] },
  mail: { label: "Emails", singular: "Email", aliases: ["mail", "email", "emails"] },
};

const REFERENCE_ICONS: Record<string, LucideIcon> = {
  canvas: LayoutGrid,
  note: StickyNote,
  doc: FileText,
  artifact: Package,
  asset: ImageIcon,
  studio: Clapperboard,
  edit: Film,
  company: Building2,
  contact: User,
  campaign: Megaphone,
  invoice: Receipt,
  post: MessageSquare,
  mail: Mail,
};

export function iconForReferencePrefix(prefix: string): LucideIcon {
  const normalized = normalizeEntityMentionPrefix(prefix);
  return REFERENCE_ICONS[normalized] ?? Layers;
}

export function sanitizeMentionLabel(label: string): string {
  return label.replace(/[\r\n]+/g, " ").replace(/[[\]]/g, "").trim() || "Untitled";
}

export function referenceItemToMarkdown(item: ReferenceItemOption): string {
  const safeTitle = sanitizeMentionLabel(item.title);
  if (item.kind === "canvas" && item.canvasId) {
    return `[@canvas:${safeTitle}](${buildCanvasMentionHref(item.canvasId)}) `;
  }
  if (item.kind === "note" && item.noteId) {
    return `[@note:${safeTitle}](${buildNoteMentionHref(item.noteId)}) `;
  }
  if (item.kind === "doc" && item.documentId) {
    return `[@doc:${safeTitle}](${buildDocMentionHref({ documentId: item.documentId, href: item.href ?? null })}) `;
  }
  if (item.kind === "artifact" && item.artifactSource && item.artifactId) {
    return `[@artifact:${safeTitle}](${buildArtifactMentionHref({ source: item.artifactSource, artifactId: item.artifactId, href: item.href ?? null })}) `;
  }
  if (item.kind === "entity" && item.pluginKey && item.entityKind && item.entityId) {
    const href = buildEntityMentionHref({
      pluginKey: item.pluginKey,
      entityKind: item.entityKind,
      entityId: item.entityId,
      href: item.href ?? null,
    });
    return `[@${item.prefix}:${safeTitle}](${href}) `;
  }
  return `@${item.prefix}:${safeTitle} `;
}

export function parseScopedReferenceQuery(
  rawQuery: string,
  categories: readonly ReferenceCategory[],
): { category: ReferenceCategory; search: string } | null {
  const colonIdx = rawQuery.indexOf(":");
  if (colonIdx <= 0) return null;
  const rawPrefix = rawQuery.slice(0, colonIdx).trim().toLowerCase();
  if (!rawPrefix) return null;
  const category = categories.find(
    (entry) => entry.prefix === rawPrefix || entry.aliases.includes(rawPrefix),
  );
  if (!category) return null;
  return { category, search: rawQuery.slice(colonIdx + 1).trim() };
}

function titleCase(value: string): string {
  if (!value) return "";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function stripArtifactIdPrefix(id: string, source: ArtifactMentionSource): string {
  const prefix = `${source}:`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function artifactMediaKindLabel(kind: CompanyArtifactMediaKind): string {
  switch (kind) {
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "document":
      return "Document";
    case "text":
      return "Text";
    case "file":
      return "File";
    default:
      return "Artifact";
  }
}

function useDebouncedValue(value: string, ms: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

interface UseEntityReferenceSearchOptions {
  companyId?: string | null;
  activeCategoryPrefix: string | null;
  searchQuery: string;
  enabled: boolean;
}

/**
 * Safely discovers referenceable core & plugin entity categories and searches the
 * active category. No-ops gracefully when rendered outside QueryClientProvider or
 * CompanyProvider (e.g. isolated MarkdownEditor unit tests).
 */
export function useEntityReferenceSearch(options: UseEntityReferenceSearchOptions) {
  const queryClient = useContext(QueryClientContext);
  const companyCtx = useOptionalCompany();
  const companyId = options.companyId ?? companyCtx?.selectedCompanyId ?? null;

  // QueryClient presence is static for the lifetime of a mounted React tree;
  // only isolated unit tests render MarkdownEditor without QueryClientProvider.
  if (!queryClient) {
    return {
      categories: [] as ReferenceCategory[],
      items: [] as ReferenceItemOption[],
      loading: false,
      companyId: null as string | null,
    };
  }

  return useEntityReferenceSearchWithQuery({
    companyId,
    activeCategoryPrefix: options.activeCategoryPrefix,
    searchQuery: options.searchQuery,
    enabled: options.enabled,
  });
}

function useEntityReferenceSearchWithQuery(options: {
  companyId: string | null;
  activeCategoryPrefix: string | null;
  searchQuery: string;
  enabled: boolean;
}) {
  const { companyId, activeCategoryPrefix, searchQuery, enabled } = options;
  const active = Boolean(enabled && companyId);
  const { slots } = usePluginSlots({
    slotTypes: ["canvasNode"],
    companyId: companyId ?? undefined,
    enabled: active,
  });

  const categories = useMemo<ReferenceCategory[]>(() => {
    if (!companyId) return [];
    const list: ReferenceCategory[] = [
      {
        prefix: "canvas",
        ...KNOWN_CATEGORY_META.canvas!,
        source: { kind: "canvas" },
      },
      {
        prefix: "note",
        ...KNOWN_CATEGORY_META.note!,
        source: { kind: "note" },
      },
      {
        prefix: "doc",
        ...KNOWN_CATEGORY_META.doc!,
        source: { kind: "doc" },
      },
      {
        prefix: "artifact",
        ...KNOWN_CATEGORY_META.artifact!,
        source: { kind: "artifact" },
      },
    ];
    const seen = new Set<string>(["canvas", "note", "doc", "artifact"]);
    for (const slot of slots) {
      if (!slot.entityCard?.search) continue;
      const prefix = normalizeEntityMentionPrefix(slot.entityCard.kind);
      if (!prefix || seen.has(prefix)) continue;
      seen.add(prefix);
      const known = KNOWN_CATEGORY_META[prefix];
      list.push({
        prefix,
        label: known?.label ?? `${titleCase(prefix)}s`,
        singular: known?.singular ?? titleCase(prefix),
        aliases: known?.aliases ?? [prefix, `${prefix}s`],
        source: {
          kind: "plugin",
          pluginId: slot.pluginId,
          pluginKey: slot.pluginKey,
          slotId: slot.id,
          entityKind: slot.entityCard.kind,
        },
      });
    }
    return list;
  }, [companyId, slots]);

  const activeCategory = useMemo(
    () => (activeCategoryPrefix ? categories.find((c) => c.prefix === activeCategoryPrefix) ?? null : null),
    [activeCategoryPrefix, categories],
  );

  const debouncedQuery = useDebouncedValue(searchQuery.trim(), 150);
  const needle = searchQuery.trim().toLowerCase();

  const canvasesQuery = useQuery({
    queryKey: ["planning-canvases", companyId ?? "__none__", "reference-search"],
    queryFn: () => planningCanvasesApi.list(companyId!),
    enabled: active && activeCategory?.source.kind === "canvas",
    staleTime: 30_000,
  });

  const notesQuery = useQuery({
    queryKey: companyId ? [...queryKeys.personalNotes.list(companyId), "reference-search"] : ["personal-notes", "__none__", "reference-search"],
    queryFn: () => personalNotesApi.list(companyId!),
    enabled: active && activeCategory?.source.kind === "note",
    staleTime: 30_000,
  });

  const isDocOrArtifact =
    activeCategory?.source.kind === "doc" || activeCategory?.source.kind === "artifact";
  const artifactSearchKind = activeCategory?.source.kind === "doc" ? "document" : "all";
  const artifactsQuery = useQuery({
    queryKey: [
      "company-artifacts",
      companyId ?? "__none__",
      "reference-search",
      artifactSearchKind,
      debouncedQuery,
    ],
    queryFn: () =>
      artifactsApi.list(companyId!, {
        kind: artifactSearchKind,
        q: debouncedQuery || undefined,
        limit: 30,
      }),
    enabled: active && isDocOrArtifact,
    staleTime: 15_000,
  });

  const pluginSource = activeCategory?.source.kind === "plugin" ? activeCategory.source : null;
  const pluginSearchQuery = useQuery({
    queryKey: [
      "entity-reference-search",
      companyId ?? "__none__",
      pluginSource?.pluginId ?? "",
      pluginSource?.slotId ?? "",
      debouncedQuery,
    ],
    enabled: active && Boolean(pluginSource),
    staleTime: 15_000,
    queryFn: async (): Promise<ReferenceItemOption[]> => {
      if (!pluginSource || !activeCategory || !companyId) return [];
      try {
        const res = await pluginsApi.bridgePerformAction(
          pluginSource.pluginId,
          CANVAS_CARDS_SEARCH_ACTION,
          {
            type: pluginSource.slotId,
            q: debouncedQuery,
            limit: CANVAS_CARDS_LIMITS.searchLimitMax,
          },
          companyId,
        );
        const parsed = canvasCardsSearchResultSchema.safeParse(res.data);
        if (!parsed.success) return [];
        return parsed.data.cards.map((card) => ({
          id: `entity:${pluginSource.pluginKey}:${card.type}:${card.id}`,
          kind: "entity",
          prefix: activeCategory.prefix,
          title: card.title,
          subtitle: card.subtitle ?? null,
          status: card.status ?? null,
          pluginKey: pluginSource.pluginKey,
          entityKind: card.type,
          entityId: card.id,
          href: card.href,
        }));
      } catch {
        return [];
      }
    },
  });

  const items = useMemo<ReferenceItemOption[]>(() => {
    if (!activeCategory) return [];
    if (activeCategory.source.kind === "canvas") {
      return (canvasesQuery.data ?? [])
        .filter((board) => !board.archivedAt)
        .filter((board) => !needle || board.title.toLowerCase().includes(needle))
        .slice(0, 30)
        .map((board) => ({
          id: `canvas:${board.id}`,
          kind: "canvas",
          prefix: "canvas",
          title: board.title || "Untitled canvas",
          subtitle: board.scope ? `${board.scope} canvas` : null,
          canvasId: board.id,
        }));
    }
    if (activeCategory.source.kind === "note") {
      return (notesQuery.data ?? [])
        .filter((note) => !note.archived)
        .filter(
          (note) =>
            !needle
            || note.title.toLowerCase().includes(needle)
            || note.tags.some((tag) => tag.toLowerCase().includes(needle)),
        )
        .slice(0, 30)
        .map((note) => ({
          id: `note:${note.id}`,
          kind: "note",
          prefix: "note",
          title: note.title || "Untitled note",
          subtitle: note.tags.length > 0 ? note.tags.join(", ") : null,
          noteId: note.id,
        }));
    }
    if (activeCategory.source.kind === "doc") {
      return (artifactsQuery.data?.artifacts ?? [])
        .filter((artifact) => artifact.source === "document")
        .slice(0, 30)
        .map((artifact) => {
          const documentId = stripArtifactIdPrefix(artifact.id, "document");
          return {
            id: `doc:${documentId}`,
            kind: "doc" as const,
            prefix: "doc",
            title: artifact.title || "Untitled document",
            subtitle: [artifact.issue.identifier, artifact.issue.title].filter(Boolean).join(" · ") || null,
            documentId,
            href: artifact.href,
          };
        });
    }
    if (activeCategory.source.kind === "artifact") {
      return (artifactsQuery.data?.artifacts ?? [])
        .slice(0, 30)
        .map((artifact) => {
          const rawId = stripArtifactIdPrefix(artifact.id, artifact.source);
          return {
            id: `artifact:${artifact.source}:${rawId}`,
            kind: "artifact" as const,
            prefix: "artifact",
            title: artifact.title || "Untitled artifact",
            subtitle: [
              artifactMediaKindLabel(artifact.mediaKind),
              artifact.issue.identifier,
              artifact.issue.title,
            ]
              .filter(Boolean)
              .join(" · ") || null,
            artifactSource: artifact.source,
            artifactId: rawId,
            href: artifact.href,
          };
        });
    }
    return pluginSearchQuery.data ?? [];
  }, [activeCategory, artifactsQuery.data, canvasesQuery.data, needle, notesQuery.data, pluginSearchQuery.data]);

  const loading =
    activeCategory?.source.kind === "canvas"
      ? canvasesQuery.isLoading
      : activeCategory?.source.kind === "note"
        ? notesQuery.isLoading
        : activeCategory?.source.kind === "doc" || activeCategory?.source.kind === "artifact"
          ? artifactsQuery.isFetching
          : pluginSearchQuery.isFetching;

  return {
    categories,
    items,
    loading,
    companyId,
  };
}
