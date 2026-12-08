import { useEffect, useMemo, useRef, useState } from "react";
import { buildAgentMentionHref, buildIssueReferenceHref, buildProjectMentionHref, buildUserMentionHref } from "@paperclipai/shared";
import { Bot, FolderOpen, Hash, Loader2, Search, User, X, type LucideIcon } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { MentionOption } from "@/components/MarkdownEditor";
import {
  iconForReferencePrefix,
  referenceItemToMarkdown,
  useEntityReferenceSearch,
  type ReferenceCategory,
} from "@/hooks/useEntityReferenceSearch";
import { cn } from "@/lib/utils";

interface ComposerReferencePickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId?: string | null;
  mentions?: MentionOption[];
  onSelect: (markdown: string) => void;
}

type LocalTabKind = "issue" | "project" | "agent" | "user";

interface PickerTab {
  id: string;
  label: string;
  prefix: string;
  Icon: LucideIcon;
  category?: ReferenceCategory;
  localKind?: LocalTabKind;
}

interface PickerRow {
  id: string;
  title: string;
  subtitle?: string | null;
  status?: string | null;
  markdown: string;
}

function localMentionMarkdown(option: MentionOption): string {
  if (option.kind === "issue" && option.issueIdentifier) {
    return `[${option.issueIdentifier}](${buildIssueReferenceHref(option.issueIdentifier)}) `;
  }
  if (option.kind === "project" && option.projectId) {
    return `[@${option.name}](${buildProjectMentionHref(option.projectId, option.projectColor ?? null)}) `;
  }
  if (option.kind === "user" && option.userId) {
    return `[@${option.name}](${buildUserMentionHref(option.userId)}) `;
  }
  const agentId = option.agentId ?? option.id.replace(/^agent:/, "");
  return `[@${option.name}](${buildAgentMentionHref(agentId, option.agentIcon ?? null)}) `;
}

export function ComposerReferencePicker({
  open,
  onOpenChange,
  companyId,
  mentions = [],
  onSelect,
}: ComposerReferencePickerProps) {
  const [selectedTabId, setSelectedTabId] = useState<string>("canvas");
  const [search, setSearch] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const localKindSet = useMemo(() => {
    const present = new Set<LocalTabKind>();
    for (const option of mentions) {
      const kind: LocalTabKind = option.kind ?? "agent";
      present.add(kind);
    }
    return present;
  }, [mentions]);

  const activeCategoryPrefix = selectedTabId.startsWith("local:") ? null : selectedTabId;
  const { categories, items, loading } = useEntityReferenceSearch({
    companyId,
    activeCategoryPrefix,
    searchQuery: search,
    enabled: open,
  });

  const tabs = useMemo<PickerTab[]>(() => {
    const result: PickerTab[] = categories.map((category) => ({
      id: category.prefix,
      label: category.label,
      prefix: category.prefix,
      Icon: iconForReferencePrefix(category.prefix),
      category,
    }));
    if (localKindSet.has("issue")) {
      result.push({ id: "local:issue", label: "Tasks", prefix: "task", Icon: Hash, localKind: "issue" });
    }
    if (localKindSet.has("project")) {
      result.push({ id: "local:project", label: "Projects", prefix: "project", Icon: FolderOpen, localKind: "project" });
    }
    if (localKindSet.has("agent")) {
      result.push({ id: "local:agent", label: "Agents", prefix: "agent", Icon: Bot, localKind: "agent" });
    }
    if (localKindSet.has("user")) {
      result.push({ id: "local:user", label: "People", prefix: "user", Icon: User, localKind: "user" });
    }
    return result;
  }, [categories, localKindSet]);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === selectedTabId) ?? tabs[0] ?? null,
    [selectedTabId, tabs],
  );

  useEffect(() => {
    if (!open) {
      setSearch("");
      return;
    }
    if (activeTab && activeTab.id !== selectedTabId) {
      setSelectedTabId(activeTab.id);
    }
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [activeTab, open, selectedTabId]);

  const needle = search.trim().toLowerCase();
  const rows = useMemo<PickerRow[]>(() => {
    if (!activeTab) return [];
    if (activeTab.localKind) {
      return mentions
        .filter((option) => (option.kind ?? "agent") === activeTab.localKind)
        .filter((option) => !needle || option.name.toLowerCase().includes(needle))
        .slice(0, 40)
        .map((option) => ({
          id: option.id,
          title: option.name,
          subtitle: option.issueIdentifier ?? null,
          markdown: localMentionMarkdown(option),
        }));
    }
    return items.map((item) => ({
      id: item.id,
      title: item.title,
      subtitle: item.subtitle ?? null,
      status: item.status ?? null,
      markdown: referenceItemToMarkdown(item),
    }));
  }, [activeTab, items, mentions, needle]);

  const isLoading = !activeTab?.localKind && loading;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        data-testid="composer-reference-picker"
        className="flex max-h-(--sz-80vh) flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <DialogTitle className="text-sm font-semibold text-foreground">Add reference</DialogTitle>
            <p className="text-xs text-muted-foreground">
              Tip: you can also type <span className="font-mono">@{activeTab?.prefix ?? "canvas"}:</span> right in the message.
            </p>
          </div>
          <DialogClose asChild>
            <button
              type="button"
              aria-label="Close reference picker"
              className="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-4" aria-hidden />
            </button>
          </DialogClose>
        </div>

        <div
          role="tablist"
          aria-label="Reference category"
          className="flex flex-wrap gap-1 border-b border-border bg-muted/30 px-3 py-2"
        >
          {tabs.map((tab) => {
            const selected = activeTab?.id === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`reference-tab-${tab.prefix}`}
                onClick={() => setSelectedTabId(tab.id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                  selected
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <tab.Icon className="size-3.5 shrink-0" aria-hidden />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="border-b border-border px-3 py-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <input
              ref={inputRef}
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={`Search ${(activeTab?.label ?? "items").toLowerCase()}…`}
              aria-label="Search references"
              data-testid="composer-reference-search"
              className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
            />
          </div>
        </div>

        <div className="min-h-(--sz-12rem) flex-1 overflow-y-auto p-2">
          {isLoading && rows.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              <span>Searching…</span>
            </div>
          ) : rows.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              No matching {(activeTab?.label ?? "items").toLowerCase()}.
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              {rows.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  data-testid="composer-reference-row"
                  onClick={() => {
                    onSelect(row.markdown);
                    onOpenChange(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {activeTab ? (
                    <activeTab.Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  ) : null}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium text-foreground">{row.title}</span>
                    {row.subtitle ? (
                      <span className="truncate text-xs text-muted-foreground">{row.subtitle}</span>
                    ) : null}
                  </span>
                  {row.status ? (
                    <span className="shrink-0 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-(length:--text-nano) text-muted-foreground">
                      {row.status}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
