/**
 * Per-member RBAC access table for Books & KDP (`Setup -> Access`).
 * Keys: action key, `tool:<name>`, `api:<routeKey>`.
 * Owners and admins always pass; limited members need the listed permission when Setup is in `enforce` mode.
 *
 * - `books.catalog`: Studio bridge reads, links, estimates and generations, pen names, imprints, series, books, research, comics, EPUB/PDF exports, launch playbooks, ad proposals.
 *   `approve` is required to approve or reject Amazon Ads spend proposals, and to start a paid Studio generation.
 * - `books.settings`: KDP connector & research/ads configuration and setup status.
 * - `ADMIN_ONLY`: managed skill sync (`books.sync-skills`).
 */
import {
  ADMIN_ONLY,
  CANVAS_CARDS_RELATED_ACTION,
  CANVAS_CARDS_RESOLVE_ACTION,
  CANVAS_CARDS_SEARCH_ACTION,
  COCKPIT_ROUTE,
  SETUP_STATUS_ROUTE,
  type AccessTable,
  type PermissionEntry,
} from "@partnersinbiz/pib-plugin-kit";

const cat = (action: PermissionEntry["action"]): PermissionEntry => ({ resource: "books.catalog", action });
const settings = (action: PermissionEntry["action"]): PermissionEntry => ({ resource: "books.settings", action });

export const BOOKS_ACCESS_TABLE: AccessTable = Object.freeze({
  // ── UI read actions ──
  "books.overview": cat("view"),
  "books.book-detail": cat("view"),
  "mine-keywords": cat("view"),
  "comic-prompt": cat("view"),
  "build-aplus": cat("view"),
  "localize-svg": cat("view"),
  "pen-names.list": cat("view"),
  "pen-names.profile": cat("view"),

  // ── Studio bridge (people only; Studio re-checks role, restriction and client scope) ──
  "studio.assets": cat("view"),
  "studio.asset-urls": cat("view"),
  "studio.models": cat("view"),
  "studio.link": cat("edit"),
  "studio.estimate": cat("edit"),
  // Spends Studio credits: limited members need `approve`, like Amazon Ads spend.
  "studio.generate": cat("approve"),

  // ── Planning Canvas entity cards ──
  [CANVAS_CARDS_RESOLVE_ACTION]: cat("view"),
  [CANVAS_CARDS_SEARCH_ACTION]: cat("view"),
  [CANVAS_CARDS_RELATED_ACTION]: cat("view"),

  // ── UI write / export / approval actions ──
  "create-imprint": cat("create"),
  "create-pen-name": cat("create"),
  "create-series": cat("create"),
  "create-book": cat("create"),
  "create-translation": cat("create"),
  "save-research": cat("create"),
  "promote-research": cat("create"),
  "stage-kdp-draft": cat("create"),
  "propose-ad-changes": cat("create"),
  "build-launch-kit": cat("create"),
  "update-book": cat("edit"),
  "update-pen-name": cat("edit"),
  "archive-pen-name": cat("edit"),
  "restore-pen-name": cat("edit"),
  "spawn-pipeline": cat("edit"),
  "upsert-bible": cat("edit"),
  "upsert-chapter": cat("edit"),
  "upsert-page": cat("edit"),
  "import-royalties": cat("edit"),
  "track-rank": cat("edit"),
  "update-draft-run": cat("edit"),
  "sync-amazon-ads": cat("edit"),
  "attach-media": cat("edit"),
  "export-kit": cat("export"),
  "compile-epub": cat("export"),
  "compile-print-pdf": cat("export"),
  "decide-ad-proposal": cat("approve"),
  "save-connector": settings("edit"),
  "books.sync-skills": ADMIN_ONLY,

  // ── Agent tools (matching permissions) ──
  "tool:books-overview": cat("view"),
  "tool:books-list": cat("view"),
  "tool:books-get": cat("view"),
  "tool:books-comic-prompt": cat("view"),
  "tool:books-cover-spec": cat("view"),
  "tool:books-preflight": cat("view"),
  "tool:books-mine-keywords": cat("view"),
  "tool:books-series-funnel": cat("view"),
  "tool:books-build-aplus": cat("view"),
  "tool:books-localize-svg": cat("view"),
  "tool:books-list-pen-names": cat("view"),
  "tool:books-get-pen-name": cat("view"),
  "tool:books-create-imprint": cat("create"),
  "tool:books-create-pen-name": cat("create"),
  "tool:books-create-series": cat("create"),
  "tool:books-create-book": cat("create"),
  "tool:books-save-research": cat("create"),
  "tool:books-stage-kdp-draft": cat("create"),
  "tool:books-propose-ad-changes": cat("create"),
  "tool:books-create-translation": cat("create"),
  "tool:books-launch-playbook": cat("create"),
  "tool:books-update-book": cat("edit"),
  "tool:books-update-pen-name": cat("edit"),
  "tool:books-spawn-pipeline": cat("edit"),
  "tool:books-upsert-bible": cat("edit"),
  "tool:books-upsert-chapter": cat("edit"),
  "tool:books-upsert-page": cat("edit"),
  "tool:books-import-royalties": cat("edit"),
  "tool:books-track-rank": cat("edit"),
  "tool:books-sync-amazon-ads": cat("edit"),
  "tool:books-attach-media": cat("edit"),
  "tool:books-export-kit": cat("export"),
  "tool:books-compile-epub": cat("export"),
  "tool:books-compile-print-pdf": cat("export"),

  // ── API routes ──
  [`api:${SETUP_STATUS_ROUTE.routeKey}`]: settings("view"),
  [`api:${COCKPIT_ROUTE.routeKey}`]: cat("view"),
});

export const ACCESS_TABLE = BOOKS_ACCESS_TABLE;
