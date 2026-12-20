/**
 * Studio's access table (PAR-12578 plan 4.4, ticket PAR-12687): which permission each page action and agent tool
 * needs when a company's access switch is `report` or `enforce`. With the switch `off` (every company today) the
 * guard passes every call on unchanged.
 *
 * The rows only add a gate in front of the handlers; the handlers keep their own role checks (viewers look only,
 * caps and the balance are owner-only, an agent limit is owner or admin). `studio.work` is not scopable, so no row is
 * `scoped`. The 9 data handlers carry no caller and are not in this table (plan 4.4, S13).
 *
 * Rule of thumb: reading is `view`; making a new asset, board, edit or task is `create`; changing one is `edit`;
 * archiving or deleting is `delete`; anything that leaves Studio (Drive save, read-only share links) is `export`.
 */
import { ANY_MEMBER, CHANGES_ACCESS, type AccessTable, type AccessTableEntry, type PermissionEntry } from "@partnersinbiz/pib-plugin-kit";

const work = (action: PermissionEntry["action"]): PermissionEntry => ({ resource: "studio.work", action });
const VIEW = work("view");
const CREATE = work("create");
const EDIT = work("edit");
const DELETE = work("delete");
const EXPORT = work("export");
const SETTINGS_EDIT: PermissionEntry = { resource: "studio.settings", action: "edit" };

const rows = (entry: AccessTableEntry, keys: string[]) => Object.fromEntries(keys.map((key) => [key, entry]));

export const STUDIO_ACCESS_TABLE: AccessTable = Object.freeze({
  // The caller's own role, which the page reads first to lay itself out; it names no record.
  me: ANY_MEMBER("returns only the caller's own role, which every Studio page reads to lay itself out"),

  // Credit caps, the Higgsfield balance, agent limits and spend by member. The handlers still allow only an owner (or an admin for an agent limit).
  ...rows(SETTINGS_EDIT, ["set-cap", "set-balance", "set-agent-limit", "member-usage"]),

  // Page actions.
  ...rows(VIEW, [
    "asset-url", "asset-urls", "asset-data", "board-library", "board-generation", "board-client", "board-brand-palette", "brand-kit", "drive-list", "drive-thumbs", "drive-transfer",
    "prompt-templates", "canvas-templates", "canvas-text-drafts",
    "canvas.cards.resolve", "canvas.cards.search",
    "video-edit-list", "video-edit-get", "video-edit-render-status", "video-edit-versions-list", "video-edit-detect-beats", "video-edit-brand-kit-get",
    "video-edit-template-list", "video-edit-transcript", "studio-search-stock", "studio-qa-asset", "studio-chat-get",
  ]),
  ...rows(CREATE, [
    "estimate", "generate", "studio-lipsync", "drive-import", "layout-save", "svg-export-png", "upload-image", "make-sticker", "give-prepare", "give-record", "give-discard",
    "canvas-create", "video-edit-create", "video-edit-render", "video-edit-template-save", "video-edit-from-template",
    "gemini-write", "video-edit-motion-card", "studio-import-stock", "studio-chat-send", "studio-chat-reset",
  ]),
  ...rows(EDIT, [
    "review", "request-partner-signoff", "svg-save-version", "save-prompt-template", "save-canvas-template", "canvas-text-draft-taken", "canvas-save",
    "canvas-version-save", "canvas-version-restore", "canvas-comment-add", "board-client-set",
    "video-edit-apply-ops", "video-edit-caption", "video-edit-reframe", "video-edit-remove-background", "video-edit-use-cut-out",
    "video-edit-change-background", "video-edit-cancel-matte", "video-edit-cut-to-beat", "video-edit-cut-silences", "video-edit-cut-ranges",
    "video-edit-voiceover", "video-edit-music", "video-edit-add-sfx", "video-edit-cancel-render", "video-edit-version-save",
    "video-edit-restore", "video-edit-brand-kit-save", "video-edit-apply-brand-kit",
  ]),
  ...rows(DELETE, ["delete-prompt-template", "delete-canvas-template", "canvas-archive", "video-edit-delete"]),
  // Saving to Drive and read-only share links take work out of Studio; the share list carries the secret link paths.
  ...rows(EXPORT, ["drive-save", "canvas-share-list"]),
  // A read-only share link is access to the canvas (PAR-16697 stage 3b, D1).
  ...rows(CHANGES_ACCESS(EXPORT), ["canvas-share-create", "canvas-share-revoke"]),

  // Agent tools: the person the run works for needs the same permission as the matching page action.
  ...rows(VIEW, [
    "tool:studio-usage", "tool:studio-generation-status", "tool:studio-list-assets", "tool:studio-get-asset", "tool:studio-qa-asset",
    "tool:studio-drive-transfer", "tool:studio-brand-kit", "tool:studio-search-stock",
    "tool:canvas-list", "tool:canvas-get",
    "tool:video-edit-get", "tool:video-edit-list", "tool:video-edit-detect-beats", "tool:video-edit-render-status",
    "tool:video-edit-template-list", "tool:video-edit-versions-list", "tool:video-edit-transcript",
  ]),
  ...rows(CREATE, [
    "tool:studio-estimate", "tool:studio-generate", "tool:studio-lipsync", "tool:studio-import-from-attachment", "tool:studio-import-stock",
    "tool:canvas-create-from-brief",
    "tool:video-edit-create", "tool:video-edit-render", "tool:video-edit-template-save", "tool:video-edit-from-template",
    "tool:video-edit-motion-card", "tool:studio-write",
  ]),
  ...rows(EDIT, [
    "tool:studio-review-asset", "tool:studio-request-partner-signoff", "tool:studio-link-asset", "tool:canvas-write-text", "tool:canvas-update",
    "tool:video-edit-apply-ops", "tool:video-edit-caption", "tool:video-edit-reframe", "tool:video-edit-remove-background",
    "tool:video-edit-use-cut-out", "tool:video-edit-change-background", "tool:video-edit-cancel-matte",
    "tool:video-edit-voiceover", "tool:video-edit-music", "tool:video-edit-add-sfx",
    "tool:video-edit-cut-to-beat", "tool:video-edit-cut-silences", "tool:video-edit-cut-ranges", "tool:video-edit-cancel-render",
    "tool:video-edit-version-save", "tool:video-edit-restore",
    // get and save in one tool: the row asks for edit, the stricter of the two.
    "tool:video-edit-brand-kit",
    "tool:video-edit-apply-brand-kit",
  ]),
  ...rows(DELETE, ["tool:video-edit-delete"]),
  ...rows(EXPORT, ["tool:studio-drive-save"]),
});
