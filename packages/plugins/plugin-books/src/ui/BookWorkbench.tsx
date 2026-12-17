import { useEffect, useState, type ChangeEvent, type CSSProperties } from "react";
import { Button, Field, Input, PageMessage, Select, Section, errorText } from "@partnersinbiz/pib-plugin-ui";
import { useBooksAction } from "./actions.js";
import { LegacyAuthorChip, PenNameSelect } from "./PenNames.js";
import { StudioAssetSlot, StudioRefsField } from "./StudioAssetPicker.js";
import { StudioGenerateButton } from "./StudioGeneratePanel.js";
import { buildCoverPrompt } from "../comic-engine.js";
import {
  BOOK_STATUSES,
  COMIC_ART_STYLES,
  COMIC_LAYOUTS,
  KDP_PAPER_STOCKS,
  KDP_TRIM_SIZES,
  type BibleEntryRecord,
  type BookPageRecord,
  type BookRecord,
  type ChapterRecord,
  type ComicPanel,
  type KdpPaperStock,
} from "../domain.js";
import type { KdpCoverSpec, KdpPreflightReport, KdpRoyaltyEstimate, PnlSummary } from "../kdp-math.js";
import { TRANSLATION_TARGETS } from "../growth-books.js";
import type { KdpDraftRunRecord, PenNameRecord, RankSnapshotRecord } from "../domain.js";
import type { BookMediaMeta, LaunchKitRecord } from "../db.js";
import { applySvgTranslations, extractSvgTextSlots, type SvgTextSlot } from "../svg-localize.js";

interface BookDetailData {
  book: BookRecord;
  bible: BibleEntryRecord[];
  chapters: ChapterRecord[];
  pages: BookPageRecord[];
  rankSnapshots: RankSnapshotRecord[];
  draftRuns: KdpDraftRunRecord[];
  launchKit: LaunchKitRecord | null;
  media: BookMediaMeta[];
  coverSpec: KdpCoverSpec;
  royaltyEst: KdpRoyaltyEstimate;
  preflight: KdpPreflightReport;
  pnl: PnlSummary;
}

const card: CSSProperties = {
  padding: 14,
  borderRadius: 12,
  border: "1px solid var(--border)",
  background: "var(--card)",
  display: "grid",
  gap: 10,
};
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" };
const muted: CSSProperties = { fontSize: 12, color: "var(--muted-foreground)" };
const textareaStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  font: "inherit",
  fontSize: 12.5,
  padding: 8,
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "transparent",
  color: "inherit",
  resize: "vertical",
};

function downloadFile(name: string, content: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadBase64File(name: string, base64: string, mime: string) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const money = (cents: number, cur = "USD") => `${cur === "USD" ? "$" : `${cur} `}${(cents / 100).toFixed(2)}`;

export function BookWorkbench({ companyId, bookId, onBack, onChanged }: { companyId: string; bookId: string; onBack: () => void; onChanged: () => void }) {
  const [rev, setRev] = useState(0);
  const [subTab, setSubTab] = useState<"meta" | "bible" | "content" | "preflight" | "launch">("meta");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "success" | "danger" } | null>(null);
  const [compiledPrompt, setCompiledPrompt] = useState<string | null>(null);

  const [d, setD] = useState<BookDetailData | null>(null);
  const loadBookDetail = useBooksAction("books.book-detail");
  const updateBook = useBooksAction("update-book");
  const listPenNames = useBooksAction("pen-names.list");
  const [penNames, setPenNames] = useState<PenNameRecord[]>([]);
  const [penRev, setPenRev] = useState(0);
  const spawnPipeline = useBooksAction("spawn-pipeline");
  const upsertBible = useBooksAction("upsert-bible");
  const upsertChapter = useBooksAction("upsert-chapter");
  const upsertPage = useBooksAction("upsert-page");
  const comicPrompt = useBooksAction("comic-prompt");
  const exportKit = useBooksAction("export-kit");
  const stageDraft = useBooksAction("stage-kdp-draft");
  const createTranslation = useBooksAction("create-translation");
  const compileEpub = useBooksAction("compile-epub");
  const compilePrintPdf = useBooksAction("compile-print-pdf");
  const attachMedia = useBooksAction("attach-media");
  const buildLaunchKit = useBooksAction("build-launch-kit");

  useEffect(() => {
    let alive = true;
    void loadBookDetail({ companyId, bookId })
      .then((data) => {
        if (alive) setD(data as BookDetailData);
      })
      .catch((err) => {
        if (alive) setMsg({ text: errorText(err), tone: "danger" });
      });
    return () => {
      alive = false;
    };
  }, [companyId, bookId, rev]);

  useEffect(() => {
    let alive = true;
    void listPenNames({ companyId })
      .then((list) => { if (alive) setPenNames(list as PenNameRecord[]); })
      .catch(() => { /* the select just stays empty; saving still works */ });
    return () => { alive = false; };
  }, [companyId, penRev]);

  const [translateLang, setTranslateLang] = useState("es");
  const [draftEdition, setDraftEdition] = useState<"ebook" | "paperback" | "hardcover">("paperback");
  const [magnetUrl, setMagnetUrl] = useState("");
  const [svgInput, setSvgInput] = useState("");
  const [svgSlots, setSvgSlots] = useState<SvgTextSlot[]>([]);
  const [svgMap, setSvgMap] = useState<Record<string, string>>({});

  const book = d?.book;

  // Editable metadata state (lazy-initialized from loaded book)
  const [metaDraft, setMetaDraft] = useState<{
    title: string;
    subtitle: string;
    authorName: string;
    penNameId: string;
    status: string;
    descriptionHtml: string;
    categoriesText: string;
    keywordsText: string;
    trimSize: string;
    paperStock: KdpPaperStock;
    targetPages: string;
    ebookPrice: string;
    listPrice: string;
    coverAssetId: string;
    wrapCoverAssetId: string;
    asin: string;
    aiText: string;
    aiImages: string;
  } | null>(null);

  const form = metaDraft ?? (book ? {
    title: book.title,
    subtitle: book.subtitle,
    authorName: book.authorName,
    penNameId: book.penNameId ?? "",
    status: book.status,
    descriptionHtml: book.descriptionHtml,
    categoriesText: book.categories.join("\n"),
    keywordsText: book.keywords.join("\n"),
    trimSize: book.trimSize,
    paperStock: book.paperStock,
    targetPages: String(book.targetPages),
    ebookPrice: (book.ebookPriceCents / 100).toFixed(2),
    listPrice: (book.listPriceCents / 100).toFixed(2),
    coverAssetId: book.coverAssetId ?? "",
    wrapCoverAssetId: book.wrapCoverAssetId ?? "",
    asin: book.asin ?? "",
    aiText: book.aiDisclosure.text ?? "",
    aiImages: book.aiDisclosure.images ?? "",
  } : null);

  // Quick add forms for Bible, Chapter, Comic Page
  const [bibleName, setBibleName] = useState("");
  const [bibleType, setBibleType] = useState<"character" | "location" | "style" | "fact" | "glossary">("character");
  const [bibleSummary, setBibleSummary] = useState("");
  const [bibleVisual, setBibleVisual] = useState("");
  const [bibleRefs, setBibleRefs] = useState("");

  const [chTitle, setChTitle] = useState("");
  const [chOutline, setChOutline] = useState("");
  const [chContent, setChContent] = useState("");

  const [pgLayout, setPgLayout] = useState("dynamic-3");
  const [pgGutter, setPgGutter] = useState<"clean" | "dynamic-bolt" | "borderless" | "watercolor-bleed">("dynamic-bolt");
  const [pgStyle, setPgStyle] = useState("watercolor-comic");
  const [pgPanel1, setPgPanel1] = useState("");
  const [pgCaption1, setPgCaption1] = useState("");
  const [pgPanel2, setPgPanel2] = useState("");
  const [pgDialogue2, setPgDialogue2] = useState("");

  const refreshAll = () => {
    setRev((n) => n + 1);
    onChanged();
  };

  if (!d || !book || !form) {
    return (
      <div style={card}>
        <div style={{ ...row, justifyContent: "space-between" }}>
          <strong>Loading book workspace…</strong>
          <Button variant="secondary" onClick={onBack}>Back</Button>
        </div>
      </div>
    );
  }

  const curBook = book;
  const curDetail = d;
  const isVisual = curBook.format === "comic" || curBook.format === "illustrated";

  async function saveMeta() {
    if (!form) return;
    setBusy(true);
    setMsg(null);
    try {
      await updateBook({
        companyId,
        bookId,
        title: form.title,
        subtitle: form.subtitle,
        // A linked book's author is its pen name: never send a typed authorName alongside one.
        ...(form.penNameId ? {} : { authorName: form.authorName }),
        ...(form.penNameId !== (curBook.penNameId ?? "") ? { penNameId: form.penNameId } : {}),
        status: form.status,
        descriptionHtml: form.descriptionHtml,
        categories: form.categoriesText.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 3),
        keywords: form.keywordsText.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 7),
        trimSize: form.trimSize,
        paperStock: form.paperStock,
        targetPages: Math.max(24, Number.parseInt(form.targetPages, 10) || 36),
        ebookPriceCents: Math.max(99, Math.round((Number.parseFloat(form.ebookPrice) || 4.99) * 100)),
        listPriceCents: Math.max(99, Math.round((Number.parseFloat(form.listPrice) || 12.99) * 100)),
        coverAssetId: form.coverAssetId.trim() || null,
        wrapCoverAssetId: form.wrapCoverAssetId.trim() || null,
        asin: form.asin.trim() || null,
        aiDisclosure: {
          ...(form.aiText ? { text: form.aiText } : {}),
          ...(form.aiImages ? { images: form.aiImages } : {}),
          toolsUsed: "Paperclip Studio (Nano Banana 3)",
        },
      });
      setMetaDraft(null);
      refreshAll();
      setMsg({ text: "Book saved.", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runSpawnPipeline() {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await spawnPipeline({ companyId, bookId })) as { issueIds: string[] };
      refreshAll();
      setMsg({ text: `Created ${out.issueIds.length} agent pipeline issues in Paperclip Projects.`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function addBible() {
    if (!bibleName.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const out = (await upsertBible({
        companyId,
        bookId: curBook.id,
        seriesId: curBook.seriesId,
        entryType: bibleType,
        name: bibleName.trim(),
        summary: bibleSummary.trim(),
        visualPrompt: bibleVisual.trim(),
        referenceAssetIds: bibleRefs.split(",").map((s) => s.trim()).filter(Boolean),
      })) as { characterSheetPrompt?: string | null };
      setBibleName("");
      setBibleSummary("");
      setBibleVisual("");
      setBibleRefs("");
      if (out.characterSheetPrompt) setCompiledPrompt(out.characterSheetPrompt);
      refreshAll();
      setMsg({ text: "Added Bible entry (Nano Banana 3 turnaround prompt ready below).", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function addChapter() {
    if (!chTitle.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await upsertChapter({
        companyId,
        bookId: curBook.id,
        position: curDetail.chapters.length + 1,
        title: chTitle.trim(),
        outline: chOutline.trim(),
        contentMd: chContent,
        status: chContent.trim() ? "draft" : "outline",
      });
      setChTitle("");
      setChOutline("");
      setChContent("");
      refreshAll();
      setMsg({ text: "Chapter added.", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function addComicPage() {
    if (!pgPanel1.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const panels: ComicPanel[] = [
        { panelNumber: 1, shot: "wide establishing", visual: pgPanel1.trim(), ...(pgCaption1.trim() ? { caption: pgCaption1.trim() } : {}) },
      ];
      if (pgPanel2.trim()) {
        panels.push({
          panelNumber: 2,
          shot: "dramatic close-up",
          visual: pgPanel2.trim(),
          ...(pgDialogue2.trim() ? { dialogue: [{ speaker: "Lead", text: pgDialogue2.trim(), style: "speech" }] } : {}),
        });
      }
      await upsertPage({
        companyId,
        bookId: curBook.id,
        pageNumber: curDetail.pages.length + 1,
        layoutTemplate: pgLayout,
        gutterStyle: pgGutter,
        artStyle: pgStyle,
        panels,
        status: "scripted",
      });
      setPgPanel1("");
      setPgCaption1("");
      setPgPanel2("");
      setPgDialogue2("");
      refreshAll();
      setMsg({ text: `Added Page ${curDetail.pages.length + 1}.`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function buildPagePrompt(pageNumber: number, editableSvg: boolean) {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await comicPrompt({ companyId, bookId: curBook.id, pageNumber, editableSvg })) as { prompt: string; recommendedRatio: string; recommendedResolution: string; referenceAssetIds: string[] };
      setCompiledPrompt(
        `[Nano Banana 3 · ${out.recommendedRatio} · ${out.recommendedResolution}${editableSvg ? " · task: svg_layering" : ""}${out.referenceAssetIds.length ? ` · refs: ${out.referenceAssetIds.join(", ")}` : ""}]\n\n${out.prompt}`,
      );
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runExport(kind: "kit" | "html") {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await exportKit({ companyId, bookId: curBook.id })) as { kit: unknown; printHtml: string };
      const slug = curBook.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "book";
      if (kind === "kit") {
        downloadFile(`${slug}-kdp-submission-kit.json`, JSON.stringify(out.kit, null, 2), "application/json");
      } else {
        downloadFile(`${slug}-print-preview.html`, out.printHtml, "text/html");
      }
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runStageDraft() {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await stageDraft({ companyId, bookId: curBook.id, edition: draftEdition })) as { runbook: { cliHint: string; steps: Array<{ step: number; action: string }> } };
      refreshAll();
      setCompiledPrompt(
        `[pib-browser KDP Bookshelf Draft Assist — STOP BEFORE PUBLISH]\nCommand:\n${out.runbook.cliHint}\n\nSteps:\n${out.runbook.steps.map((s) => `${s.step}. ${s.action}`).join("\n")}`,
      );
      setMsg({ text: `Staged ${draftEdition} KDP Bookshelf Draft runbook (human clicks final Publish).`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runTranslate() {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await createTranslation({ companyId, bookId: curBook.id, targetLanguage: translateLang, spawnPipeline: true })) as { book: BookRecord; clonedPages: number };
      refreshAll();
      setMsg({
        text: `Created ${translateLang.toUpperCase()} edition "${out.book.title}" (${out.clonedPages} comic pages preserved with SVG asset links for instant bubble translation).`,
        tone: "success",
      });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runCompileEpub() {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await compileEpub({
        companyId,
        bookId: curBook.id,
        ...(magnetUrl.trim() ? { readerMagnetUrl: magnetUrl.trim() } : {}),
      })) as { filename: string; mime: string; base64: string; bytes: number; sectionCount: number; isBundle: boolean; childBooksIncluded: number; fixedLayout: boolean; embeddedImageCount: number };
      downloadBase64File(out.filename, out.base64, out.mime);
      setMsg({
        text: `Compiled ${out.filename} (${Math.max(1, Math.round(out.bytes / 1024))} KB, ${out.fixedLayout ? "Fixed-Layout Comic EPUB 3" : "EPUB 3"}, ${out.embeddedImageCount} embedded image(s), ${out.sectionCount} sections).`,
        tone: "success",
      });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runCompilePrintPdf() {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await compilePrintPdf({ companyId, bookId: curBook.id })) as {
        filename: string;
        mime: string;
        base64: string;
        bytes: number;
        pageCount: number;
        pdfWidthIn: number;
        pdfHeightIn: number;
        embeddedImageCount: number;
      };
      downloadBase64File(out.filename, out.base64, out.mime);
      setMsg({
        text: `Compiled ${out.filename} (${Math.max(1, Math.round(out.bytes / 1024))} KB, ${out.pageCount} pages @ ${out.pdfWidthIn}″×${out.pdfHeightIn}″ KDP trim+bleed, ${out.embeddedImageCount} full-bleed image(s)).`,
        tone: "success",
      });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function onUploadMedia(e: ChangeEvent<HTMLInputElement>, role: "cover" | "page", pageNumber?: number) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setMsg(null);
    try {
      const dataUrl = await new Promise<string>((res, rej) => {
        const reader = new FileReader();
        reader.onload = () => res(String(reader.result ?? ""));
        reader.onerror = () => rej(new Error("Could not read image file."));
        reader.readAsDataURL(file);
      });
      const out = (await attachMedia({
        companyId,
        bookId: curBook.id,
        role,
        ...(pageNumber !== undefined ? { pageNumber } : {}),
        base64: dataUrl,
      })) as { media: BookMediaMeta };
      refreshAll();
      setMsg({
        text: `Attached ${role === "cover" ? "Cover" : `Page ${pageNumber}`} artwork (${out.media.width}×${out.media.height} px ${out.media.mime}) for Fixed-Layout EPUB & Print PDF.`,
        tone: "success",
      });
    } catch (err) {
      setMsg({ text: errorText(err), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runBuildLaunch(spawnLaunchIssues: boolean) {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await buildLaunchKit({ companyId, bookId: curBook.id, spawnLaunchIssues })) as {
        spawned?: { issueIds: string[] } | null;
      };
      refreshAll();
      setMsg({
        text: spawnLaunchIssues && out.spawned
          ? `Generated 14-day Launch Kit & spawned ${out.spawned.issueIds.length} Social/Campaigns/Studio agent issues.`
          : "Generated 14-day Launch Playbook & 5 Amazon A+ Content modules.",
        tone: "success",
      });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  function extractSvgBubbles() {
    const slots = extractSvgTextSlots(svgInput);
    setSvgSlots(slots);
    const init: Record<string, string> = {};
    for (const s of slots) init[String(s.index)] = s.originalText;
    setSvgMap(init);
    if (!slots.length) setMsg({ text: "No <text> elements found in that SVG markup.", tone: "danger" });
  }

  function downloadLocalizedSvg() {
    const out = applySvgTranslations(svgInput, svgMap);
    const slug = curBook.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "comic";
    downloadFile(`${slug}-localized-${curBook.language}.svg`, out.svg, "image/svg+xml");
    setMsg({ text: `Downloaded localized SVG (${out.replacedCount}/${out.totalSlots} text layers updated, artwork untouched).`, tone: "success" });
  }

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div style={{ ...row, justifyContent: "space-between" }}>
        <div>
          <strong style={{ fontSize: 17 }}>{book.title}</strong>
          <div style={muted}>
            {book.format} · {book.status} · {book.trimSize} ({book.targetPages}p {book.paperStock}) · Preflight: {d.preflight.ready ? "READY" : `${d.preflight.failCount} blocker(s)`}
          </div>
        </div>
        <div style={row}>
          <Select value={translateLang} onChange={(e) => setTranslateLang(e.target.value)} style={{ width: 150 }}>
            {Object.entries(TRANSLATION_TARGETS).map(([code, meta]) => (
              <option key={code} value={code}>{meta.label}</option>
            ))}
          </Select>
          <Button variant="secondary" disabled={busy} onClick={() => void runTranslate()}>Translate Edition</Button>
          <Button variant="secondary" disabled={busy} onClick={() => void runSpawnPipeline()}>
            {book.pipelineIssueIds.length ? `Spawn more issues (${book.pipelineIssueIds.length})` : "Spawn Agent Pipeline"}
          </Button>
          <Button variant="secondary" onClick={onBack}>Back to Catalog</Button>
        </div>
      </div>

      {msg ? <PageMessage tone={msg.tone} message={msg.text} /> : null}

      <div style={row}>
        {([
          ["meta", "Brief & KDP Metadata"],
          ["bible", `Character & World Bible (${d.bible.length})`],
          ["content", isVisual ? `Comic / Illustrated Pages (${d.pages.length})` : `Chapters (${d.chapters.length})`],
          ["preflight", `Cover, EPUB & Preflight (${d.preflight.passCount}/${d.preflight.checks.length})`],
          ["launch", `Launch & A+ Kit${d.launchKit ? " ✓" : ""}`],
        ] as const).map(([id, label]) => (
          <Button key={id} variant={subTab === id ? "primary" : "secondary"} style={{ height: 30, fontSize: 12.5 }} onClick={() => setSubTab(id)}>
            {label}
          </Button>
        ))}
      </div>

      {subTab === "meta" ? (
        <div style={card}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 10 }}>
            <Field label="Title"><Input value={form.title} onChange={(e) => setMetaDraft({ ...form, title: e.target.value })} /></Field>
            <Field label="Subtitle"><Input value={form.subtitle} onChange={(e) => setMetaDraft({ ...form, subtitle: e.target.value })} /></Field>
            <Field label="Pen name (author)">
              <PenNameSelect companyId={companyId} penNames={penNames.filter((p) => p.status === "active" || p.id === form.penNameId)} value={form.penNameId}
                onChange={(id) => setMetaDraft({ ...form, penNameId: id })} onCreated={() => setPenRev((n) => n + 1)} />
              {!form.penNameId ? <Input style={{ marginTop: 6 }} aria-label="Author name (no pen name)" placeholder="Author name, if no pen name" value={form.authorName} onChange={(e) => setMetaDraft({ ...form, authorName: e.target.value })} /> : null}
              <LegacyAuthorChip companyId={companyId} book={curBook} penNames={penNames.filter((p) => p.status === "active")} onChanged={() => { setMetaDraft(null); setPenRev((n) => n + 1); refreshAll(); }} />
            </Field>
            <Field label="Stage">
              <Select value={form.status} onChange={(e) => setMetaDraft({ ...form, status: e.target.value })}>
                {BOOK_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </Field>
            <Field label="KDP Trim Size">
              <Select value={form.trimSize} onChange={(e) => setMetaDraft({ ...form, trimSize: e.target.value })}>
                {KDP_TRIM_SIZES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </Select>
            </Field>
            <Field label="Paper Stock">
              <Select value={form.paperStock} onChange={(e) => setMetaDraft({ ...form, paperStock: e.target.value as KdpPaperStock })}>
                {KDP_PAPER_STOCKS.map((p) => <option key={p} value={p}>{p}</option>)}
              </Select>
            </Field>
            <Field label="Target Pages (24–828)"><Input type="number" value={form.targetPages} onChange={(e) => setMetaDraft({ ...form, targetPages: e.target.value })} /></Field>
            <Field label="Kindle eBook Price ($)"><Input value={form.ebookPrice} onChange={(e) => setMetaDraft({ ...form, ebookPrice: e.target.value })} /></Field>
            <Field label="Print List Price ($)"><Input value={form.listPrice} onChange={(e) => setMetaDraft({ ...form, listPrice: e.target.value })} /></Field>
            <Field label="Amazon ASIN"><Input value={form.asin} placeholder="B0..." onChange={(e) => setMetaDraft({ ...form, asin: e.target.value })} /></Field>
            <StudioAssetSlot companyId={companyId} target={{ type: "book", id: curBook.id }} label="Studio front cover" value={form.coverAssetId.trim() || null}
              extra={<StudioGenerateButton companyId={companyId} target={{ type: "book", id: curBook.id }} label="Studio front cover" name={`${curBook.title} front cover`} disabled={busy} onRefresh={refreshAll}
                basePrompt={buildCoverPrompt({ ...curBook, authorName: form.authorName }, "vibrant editorial bookstore quality", "ebook").prompt} pen={penNames.find((x) => x.id === curBook.penNameId)} />}
              onPick={(id) => setMetaDraft({ ...form, coverAssetId: id })} onClear={() => setMetaDraft({ ...form, coverAssetId: "" })} disabled={busy} />
            <StudioAssetSlot companyId={companyId} target={{ type: "book", id: curBook.id }} label="Studio wrap cover" value={form.wrapCoverAssetId.trim() || null}
              extra={<StudioGenerateButton companyId={companyId} target={{ type: "book", id: curBook.id }} label="Studio wrap cover" name={`${curBook.title} wrap cover`} disabled={busy} onRefresh={refreshAll}
                basePrompt={buildCoverPrompt({ ...curBook, authorName: form.authorName }, "vibrant editorial bookstore quality", "wrap").prompt} pen={penNames.find((x) => x.id === curBook.penNameId)} />}
              onPick={(id) => setMetaDraft({ ...form, wrapCoverAssetId: id })} onClear={() => setMetaDraft({ ...form, wrapCoverAssetId: "" })} disabled={busy} />
            <Field label="KDP AI Disclosure (Text)">
              <Select value={form.aiText} onChange={(e) => setMetaDraft({ ...form, aiText: e.target.value })}>
                <option value="">Not answered</option>
                <option value="none">No AI</option>
                <option value="ai_assisted">AI-assisted</option>
                <option value="ai_generated">AI-generated</option>
              </Select>
            </Field>
            <Field label="KDP AI Disclosure (Images)">
              <Select value={form.aiImages} onChange={(e) => setMetaDraft({ ...form, aiImages: e.target.value })}>
                <option value="">Not answered</option>
                <option value="none">No AI</option>
                <option value="ai_assisted">AI-assisted</option>
                <option value="ai_generated">AI-generated</option>
              </Select>
            </Field>
          </div>
          <Field label="Amazon Book Description / Blurb (<= 4,000 chars)">
            <textarea rows={4} style={textareaStyle} value={form.descriptionHtml} onChange={(e) => setMetaDraft({ ...form, descriptionHtml: e.target.value })} />
          </Field>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <Field label="3 KDP Browse Categories (one per line)">
              <textarea rows={3} style={textareaStyle} value={form.categoriesText} placeholder="Juvenile Nonfiction / History / Ancient&#10;Comics & Graphic Novels / Educational" onChange={(e) => setMetaDraft({ ...form, categoriesText: e.target.value })} />
            </Field>
            <Field label="7 KDP Backend Keyword Slots (one per line, <= 50 chars each)">
              <textarea rows={5} style={textareaStyle} value={form.keywordsText} placeholder="ancient greece graphic novel kids&#10;athena history comic middle school" onChange={(e) => setMetaDraft({ ...form, keywordsText: e.target.value })} />
            </Field>
          </div>
          <div style={row}>
            <Button disabled={busy} onClick={() => void saveMeta()}>Save Book Metadata</Button>
            <label style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid var(--border)", fontSize: 12, cursor: "pointer" }}>
              <span>{curDetail.media.some((m) => m.role === "cover") ? "Replace Cover PNG/JPG ✓" : "Upload Cover Art (PNG/JPG)"}</span>
              <input type="file" accept="image/png,image/jpeg" disabled={busy} onChange={(e) => void onUploadMedia(e, "cover")} style={{ display: "none" }} />
            </label>
            <span style={muted}>
              Est. Royalties: eBook {Math.round(d.royaltyEst.ebookRoyaltyRate * 100)}% ({money(d.royaltyEst.ebookNetCents)} net) · Print ({money(d.royaltyEst.printNetCents)} net, min list {money(d.royaltyEst.minPrintListCents)})
            </span>
          </div>
        </div>
      ) : null}

      {subTab === "bible" ? (
        <div style={{ display: "grid", gap: 12 }}>
          <div style={card}>
            <strong>Add Character / World / Style Bible Entry</strong>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 10 }}>
              <Field label="Name"><Input value={bibleName} placeholder="Athena" onChange={(e) => setBibleName(e.target.value)} /></Field>
              <Field label="Type">
                <Select value={bibleType} onChange={(e) => setBibleType(e.target.value as typeof bibleType)}>
                  <option value="character">Character</option>
                  <option value="location">Location</option>
                  <option value="style">Style rule</option>
                  <option value="fact">Curriculum / Fact</option>
                  <option value="glossary">Glossary</option>
                </Select>
              </Field>
              <StudioRefsField companyId={companyId} target={{ type: "book", id: curBook.id }} label="Studio reference files"
                ids={bibleRefs.split(",").map((x) => x.trim()).filter(Boolean)} onChange={(next) => setBibleRefs(next.join(", "))} />
            </div>
            <Field label="Summary / Lore"><Input value={bibleSummary} placeholder="Goddess of War and Wisdom, guardian of Athens" onChange={(e) => setBibleSummary(e.target.value)} /></Field>
            <Field label="Visual Continuity Prompt (passed to Nano Banana 3 on every page)">
              <textarea rows={2} style={textareaStyle} value={bibleVisual} placeholder="White pleated Greek chiton with gold geometric trim, bronze Corinthian helmet, round shield and wooden spear, long dark wavy hair" onChange={(e) => setBibleVisual(e.target.value)} />
            </Field>
            <div><Button disabled={busy || !bibleName.trim()} onClick={() => void addBible()}>Add Bible Entry</Button></div>
          </div>
          {d.bible.map((entry) => (
            <div key={entry.id} style={card}>
              <div style={{ ...row, justifyContent: "space-between" }}>
                <strong>{entry.name} <span style={muted}>({entry.entryType})</span></strong>
                <span style={muted}>{entry.referenceAssetIds.length} Studio ref(s)</span>
              </div>
              {entry.summary ? <div style={{ fontSize: 13 }}>{entry.summary}</div> : null}
              {entry.visualPrompt ? <div style={muted}>Visual: {entry.visualPrompt}</div> : null}
            </div>
          ))}
        </div>
      ) : null}

      {subTab === "content" && isVisual ? (
        <div style={{ display: "grid", gap: 12 }}>
          <div style={card}>
            <strong>Add Comic / Illustrated Page (Nano Banana 3 Storyboard)</strong>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 10 }}>
              <Field label="Panel Layout">
                <Select value={pgLayout} onChange={(e) => setPgLayout(e.target.value)}>
                  {COMIC_LAYOUTS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
                </Select>
              </Field>
              <Field label="Gutter Style">
                <Select value={pgGutter} onChange={(e) => setPgGutter(e.target.value as typeof pgGutter)}>
                  <option value="clean">Clean white borders</option>
                  <option value="dynamic-bolt">Dynamic lightning split</option>
                  <option value="borderless">Full-bleed cinematic</option>
                  <option value="watercolor-bleed">Watercolor vignette bleed</option>
                </Select>
              </Field>
              <Field label="Art Style">
                <Select value={pgStyle} onChange={(e) => setPgStyle(e.target.value)}>
                  {COMIC_ART_STYLES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </Select>
              </Field>
            </div>
            <Field label="Panel 1 Visual (establishing scene)"><Input value={pgPanel1} placeholder="Athena standing on rocky overlook above sunlit Acropolis in 480 BCE" onChange={(e) => setPgPanel1(e.target.value)} /></Field>
            <Field label="Panel 1 Narrative Caption"><Input value={pgCaption1} placeholder="480 B.C.E. Ancient Greece. Every city-state honored a guardian god." onChange={(e) => setPgCaption1(e.target.value)} /></Field>
            <Field label="Panel 2 Visual (optional beat)"><Input value={pgPanel2} placeholder="Athens in flames as Persian armies march toward the temples" onChange={(e) => setPgPanel2(e.target.value)} /></Field>
            <Field label="Panel 2 Speech Bubble (optional)"><Input value={pgDialogue2} placeholder="No... my city!" onChange={(e) => setPgDialogue2(e.target.value)} /></Field>
            <div><Button disabled={busy || !pgPanel1.trim()} onClick={() => void addComicPage()}>Add Page {d.pages.length + 1}</Button></div>
          </div>
          {d.pages.map((p) => {
            const attached = curDetail.media.find((m) => m.role === "page" && m.pageNumber === p.pageNumber);
            return (
            <div key={p.id} style={card}>
              <div style={{ ...row, justifyContent: "space-between" }}>
                <strong>Page {p.pageNumber} · {p.layoutTemplate} · {p.gutterStyle}{attached ? ` · Art ${attached.width}×${attached.height} ✓` : ""}</strong>
                <div style={row}>
                  <label style={{ padding: "4px 9px", borderRadius: 7, border: "1px solid var(--border)", fontSize: 11.5, cursor: "pointer" }}>
                    <span>{attached ? "Replace Art" : "Attach PNG/JPG"}</span>
                    <input type="file" accept="image/png,image/jpeg" disabled={busy} onChange={(e) => void onUploadMedia(e, "page", p.pageNumber)} style={{ display: "none" }} />
                  </label>
                  <Button variant="secondary" style={{ height: 28, fontSize: 12 }} onClick={() => void buildPagePrompt(p.pageNumber, false)}>Nano Banana 3 Prompt (4K PNG)</Button>
                  <Button variant="secondary" style={{ height: 28, fontSize: 12 }} onClick={() => void buildPagePrompt(p.pageNumber, true)}>Editable SVG Bubbles Prompt</Button>
                </div>
              </div>
              <div style={muted}>Style: {p.artStyle} · Status: {p.status}{p.studioAssetId ? ` · Studio PNG: ${p.studioAssetId}` : ""}{p.svgAssetId ? ` · Editable SVG: ${p.svgAssetId}` : ""}</div>
              {p.panels.map((pan) => (
                <div key={pan.panelNumber} style={{ fontSize: 12.5, padding: "6px 8px", borderRadius: 6, background: "var(--background)", border: "1px solid var(--border)" }}>
                  <strong>Panel {pan.panelNumber} ({pan.shot}):</strong> {pan.visual}
                  {pan.caption ? <div style={muted}>Caption: &ldquo;{pan.caption}&rdquo;</div> : null}
                  {pan.dialogue?.map((dl, idx) => <div key={idx} style={muted}>{dl.speaker}: &ldquo;{dl.text}&rdquo;</div>)}
                </div>
              ))}
            </div>
            );
          })}
          <div style={card}>
            <strong>Instant Comic SVG Speech-Bubble Localizer (Zero Art Re-render)</strong>
            <div style={muted}>Paste any Nano Banana 3 <code>svg_layering</code> comic SVG to extract &amp; rewrite all speech bubbles/captions into another language in place.</div>
            <textarea rows={3} style={textareaStyle} value={svgInput} placeholder="<svg ...><text>Athens was named for me...</text></svg>" onChange={(e) => setSvgInput(e.target.value)} />
            <div style={row}>
              <Button variant="secondary" disabled={!svgInput.trim()} onClick={extractSvgBubbles}>Extract Speech Bubbles</Button>
              {svgSlots.length > 0 ? <Button onClick={downloadLocalizedSvg}>Download Localized SVG ({svgSlots.length} slots)</Button> : null}
            </div>
            {svgSlots.map((s) => (
              <Field key={s.index} label={`Bubble ${s.index + 1}${s.id ? ` (#${s.id})` : ""} — original: ${s.originalText.slice(0, 60)}`}>
                <Input value={svgMap[String(s.index)] ?? ""} onChange={(e) => setSvgMap((m) => ({ ...m, [String(s.index)]: e.target.value }))} />
              </Field>
            ))}
          </div>
        </div>
      ) : null}

      {subTab === "content" && !isVisual ? (
        <div style={{ display: "grid", gap: 12 }}>
          <div style={card}>
            <strong>Add Chapter {d.chapters.length + 1}</strong>
            <Field label="Chapter Title"><Input value={chTitle} onChange={(e) => setChTitle(e.target.value)} /></Field>
            <Field label="Outline / Beat Sheet"><textarea rows={2} style={textareaStyle} value={chOutline} onChange={(e) => setChOutline(e.target.value)} /></Field>
            <Field label="Draft Manuscript (Markdown)"><textarea rows={5} style={textareaStyle} value={chContent} onChange={(e) => setChContent(e.target.value)} /></Field>
            <div><Button disabled={busy || !chTitle.trim()} onClick={() => void addChapter()}>Save Chapter</Button></div>
          </div>
          {d.chapters.map((ch) => (
            <div key={ch.id} style={card}>
              <div style={{ ...row, justifyContent: "space-between" }}>
                <strong>Chapter {ch.position}: {ch.title}</strong>
                <span style={muted}>{ch.wordCount.toLocaleString()} words · {ch.status}</span>
              </div>
              {ch.outline ? <div style={muted}>{ch.outline}</div> : null}
            </div>
          ))}
        </div>
      ) : null}

      {subTab === "preflight" ? (
        <div style={{ display: "grid", gap: 12 }}>
          <Section title="Amazon KDP Print Wrap Cover & Spine Spec">
            <div style={card}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 8, fontSize: 13 }}>
                <div><div style={muted}>Trim Size</div><strong>{d.coverSpec.trimWidthIn}&Prime; × {d.coverSpec.trimHeightIn}&Prime;</strong></div>
                <div><div style={muted}>Spine Width ({d.coverSpec.paperStock})</div><strong>{d.coverSpec.spineWidthIn}&Prime;</strong></div>
                <div><div style={muted}>Full Wrap w/ 0.125&Prime; Bleed</div><strong>{d.coverSpec.fullWidthIn}&Prime; × {d.coverSpec.fullHeightIn}&Prime;</strong></div>
                <div><div style={muted}>300 DPI Canvas</div><strong>{d.coverSpec.fullWidthPx300} × {d.coverSpec.fullHeightPx300} px</strong></div>
                <div><div style={muted}>Spine Text Allowed</div><strong>{d.coverSpec.spineTextAllowed ? "Yes (>= 79p)" : "No (< 79p)"}</strong></div>
                <div><div style={muted}>Barcode Safe Box</div><strong>2.0&Prime; × 1.2&Prime; (back bottom-right)</strong></div>
              </div>
            </div>
          </Section>
          <Section title={`KDP Compliance Preflight (${d.preflight.ready ? "READY FOR KDP DRAFT" : `${d.preflight.failCount} FAIL(S)`})`}>
            <div style={card}>
              {d.preflight.checks.map((c) => (
                <div key={c.code} style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 13 }}>
                  <span style={{ fontWeight: 700, color: c.severity === "pass" ? "#16a34a" : c.severity === "warn" ? "#d97706" : "#dc2626", minWidth: 42 }}>
                    {c.severity.toUpperCase()}
                  </span>
                  <span>{c.message}</span>
                </div>
              ))}
              <div style={{ ...row, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                <Input value={magnetUrl} placeholder="Optional Reader Magnet URL for EPUB back-matter" onChange={(e) => setMagnetUrl(e.target.value)} style={{ width: 290 }} />
                <Button disabled={busy} onClick={() => void runCompileEpub()}>
                  {book.format === "bundle" ? "Compile Box-Set Omnibus (.epub)" : "Download EPUB 3 (.epub)"}
                </Button>
                <Button disabled={busy} onClick={() => void runCompilePrintPdf()}>
                  Download Print-Ready KDP PDF (.pdf)
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => void runExport("kit")}>KDP Submission Kit (.json)</Button>
                <Button variant="secondary" disabled={busy} onClick={() => void runExport("html")}>Print Preview (.html)</Button>
                <Select value={draftEdition} onChange={(e) => setDraftEdition(e.target.value as typeof draftEdition)} style={{ width: 130 }}>
                  <option value="paperback">Paperback</option>
                  <option value="ebook">Kindle eBook</option>
                  <option value="hardcover">Hardcover</option>
                </Select>
                <Button variant="secondary" disabled={busy} onClick={() => void runStageDraft()}>Stage KDP Draft (pib-browser)</Button>
              </div>
              {curDetail.draftRuns.length > 0 ? (
                <div style={{ display: "grid", gap: 4, paddingTop: 6, borderTop: "1px solid var(--border)" }}>
                  <strong style={{ fontSize: 12 }}>Recent KDP Draft Assist Runs ({curDetail.draftRuns.length})</strong>
                  {curDetail.draftRuns.slice(0, 5).map((r) => (
                    <div key={r.id} style={muted}>{r.createdAt.slice(0, 16).replace("T", " ")} · {r.edition} · {r.status} · preflight={r.preflightReady ? "pass" : "warn"}</div>
                  ))}
                </div>
              ) : null}
            </div>
          </Section>
        </div>
      ) : null}

      {subTab === "launch" ? (
        <div style={{ display: "grid", gap: 12 }}>
          <div style={card}>
            <div style={{ ...row, justifyContent: "space-between" }}>
              <div>
                <strong>14-Day Multi-Channel Launch Playbook &amp; Amazon A+ Content</strong>
                <div style={muted}>Generates BookTok/Reels/Shorts/Pinterest posts (plugin-social), ARC &amp; Reader Magnet emails (plugin-campaigns), 45s trailer voiceover (plugin-voice), and 5 KDP A+ Content modules (Studio Nano Banana 3).</div>
              </div>
              <div style={row}>
                <Button variant="secondary" disabled={busy} onClick={() => void runBuildLaunch(false)}>
                  {d.launchKit ? "Regenerate Playbook" : "Generate Playbook"}
                </Button>
                <Button disabled={busy} onClick={() => void runBuildLaunch(true)}>Generate &amp; Spawn Agent Launch Issues</Button>
              </div>
            </div>
            {d.launchKit?.spawnedIssueIds.length ? (
              <div style={muted}>Spawned {d.launchKit.spawnedIssueIds.length} Paperclip launch issue(s) for Social, Campaigns &amp; Studio agents.</div>
            ) : null}
          </div>

          {d.launchKit ? (
            <>
              <Section title={`Amazon KDP A+ Content Modules (${d.launchKit.aplusModules.length})`}>
                <div style={{ display: "grid", gap: 8 }}>
                  {d.launchKit.aplusModules.map((m) => (
                    <div key={m.slot} style={card}>
                      <strong>Slot {m.slot}: {m.kdpModuleType} ({m.dimensions})</strong>
                      <div style={{ fontSize: 13 }}><b>{m.headline}</b> — {m.bodyCopy}</div>
                      <div style={muted}>Studio Nano Banana 3 prompt: {m.studioNanoBanana3Prompt}</div>
                    </div>
                  ))}
                </div>
              </Section>

              <Section title={`BookTok / Reels / Social Launch Calendar (${d.launchKit.socialPosts.length} posts)`}>
                <div style={{ display: "grid", gap: 8 }}>
                  {d.launchKit.socialPosts.map((p, idx) => (
                    <div key={idx} style={card}>
                      <strong>Day {p.dayOffset >= 0 ? `+${p.dayOffset}` : p.dayOffset} · {p.channel} — {p.hook}</strong>
                      <div style={{ fontSize: 13 }}>{p.caption}</div>
                      <div style={muted}>Visual: {p.visualDirection} · {p.hashtags.join(" ")}</div>
                    </div>
                  ))}
                </div>
              </Section>

              <Section title={`ARC & Reader Magnet Email Sequence (${d.launchKit.emailSequence.length} emails)`}>
                <div style={{ display: "grid", gap: 8 }}>
                  {d.launchKit.emailSequence.map((em, idx) => (
                    <div key={idx} style={card}>
                      <strong>Day {em.dayOffset >= 0 ? `+${em.dayOffset}` : em.dayOffset} ({em.segment}) — {em.subject}</strong>
                      <div style={muted}>{em.previewText}</div>
                      <pre style={{ margin: 0, whiteSpace: "pre-wrap", font: "inherit", fontSize: 12.5 }}>{em.body}</pre>
                    </div>
                  ))}
                </div>
              </Section>

              <Section title="45-Second Book Trailer Voiceover Script (plugin-voice / Studio)">
                <div style={card}>
                  <pre style={{ margin: 0, whiteSpace: "pre-wrap", font: "inherit", fontSize: 12.5 }}>{d.launchKit.voiceTrailerScript}</pre>
                </div>
              </Section>
            </>
          ) : null}
        </div>
      ) : null}

      {compiledPrompt ? (
        <div style={card}>
          <div style={{ ...row, justifyContent: "space-between" }}>
            <strong>Ready for Studio (Nano Banana 3)</strong>
            <Button variant="secondary" style={{ height: 26, fontSize: 11.5 }} onClick={() => setCompiledPrompt(null)}>Dismiss</Button>
          </div>
          <textarea readOnly rows={6} style={textareaStyle} value={compiledPrompt} />
        </div>
      ) : null}
    </div>
  );
}
