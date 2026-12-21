import { useEffect, useState, type CSSProperties } from "react";
import {
  useHostContext,
  useHostLocation,
  useHostNavigation,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import {
  AccessGate,
  Button,
  EmptyState,
  Field,
  Input,
  MetricCard,
  MetricRow,
  Page,
  PageMessage,
  Section,
  Select,
  Tabs,
  errorText,
  useAccess,
  useGroupedNav,
  usePibBaseStyles,
  useUrlTab,
} from "@partnersinbiz/pib-plugin-ui";
import { useAccessMe, useBooksAction } from "./actions.js";
import { ModuleOffBanner, useModuleEnabled } from "./module-switch.js";
import {
  BOOK_FORMATS,
  KDP_MARKETPLACES,
  KDP_TRIM_SIZES,
  type BookFormat,
  type BookRecord,
  type ImprintRecord,
  type KdpConnectorConfig,
  type KdpDraftRunRecord,
  type KdpMarketplace,
  type RankSnapshotRecord,
  type ResearchRecord,
  type RoyaltyRowRecord,
  type SeriesRecord,
} from "../domain.js";
import type { PnlSummary } from "../kdp-math.js";
import type { AmazonAdCampaignRecord, AmazonAdProposalRecord } from "../amazon-ads.js";
import type { SeriesFunnelReport } from "../growth-books.js";
import { PLUGIN_ID } from "../namespace.js";
import { BookWorkbench } from "./BookWorkbench.js";
import { PenNameCards, PenNameProfilePage, PenNameSelect } from "./PenNames.js";
import type { PenNameListItem } from "../db.js";

interface OverviewData {
  imprints: ImprintRecord[];
  penNames: PenNameListItem[];
  series: SeriesRecord[];
  books: BookRecord[];
  research: ResearchRecord[];
  royalties: RoyaltyRowRecord[];
  connector: KdpConnectorConfig;
  rankSnapshots: RankSnapshotRecord[];
  draftRuns: KdpDraftRunRecord[];
  adCampaigns: AmazonAdCampaignRecord[];
  adProposals: AmazonAdProposalRecord[];
  dailyDraftsUsed: number;
  seriesFunnels: SeriesFunnelReport[];
  pnl: PnlSummary;
  byStatus: Record<string, number>;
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
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const TAB_IDS = ["dashboard", "catalog", "series", "research", "kdp", "pen-names"] as const;
type TabId = (typeof TAB_IDS)[number];
const highlight = (on: boolean): CSSProperties => (on ? { outline: "2px solid var(--primary)", outlineOffset: 1 } : {});
const scrollIntoViewRef = (on: boolean) => (el: HTMLElement | null) => { if (on && el) el.scrollIntoView?.({ block: "center" }); };

export function BooksPage(props: PluginPageProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="page" moduleName="Books & KDP">
      <BooksPageBody {...props} />
    </AccessGate>
  );
}

function BooksPageBody(_props: PluginPageProps) {
  usePibBaseStyles();
  const { companyId } = useHostContext();
  const navigation = useHostNavigation();
  const hostLocation = useHostLocation();
  const urlParams = new URLSearchParams(hostLocation.search);
  const penNameParam = urlParams.get("penName");
  const seriesParam = urlParams.get("series");
  const researchParam = urlParams.get("research");
  // `?tab=` opens a tab; ?series= and ?research= open their tab and highlight the record.
  const defaultTab: TabId = seriesParam ? "series" : researchParam ? "research" : "dashboard";
  const [tab, setTab] = useUrlTab<TabId>(TAB_IDS, defaultTab, { path: "/books", search: hostLocation.search, navigate: navigation.navigate });
  const [rev, setRev] = useState(0);
  const [openBookId, setOpenBookId] = useState<string | null>(() =>
    typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("book"),
  );
  const [formatFilter, setFormatFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "success" | "danger" } | null>(null);
  const [ov, setOv] = useState<OverviewData | null>(null);

  const loadOverview = useBooksAction("books.overview");
  const createBook = useBooksAction("create-book");
  const createSeries = useBooksAction("create-series");
  const createImprint = useBooksAction("create-imprint");
  const saveResearch = useBooksAction("save-research");
  const promoteResearch = useBooksAction("promote-research");
  const importRoyalties = useBooksAction("import-royalties");
  const saveConnector = useBooksAction("save-connector");
  const mineKeywords = useBooksAction("mine-keywords");
  const trackRank = useBooksAction("track-rank");
  const syncAmazonAds = useBooksAction("sync-amazon-ads");
  const proposeAdChanges = useBooksAction("propose-ad-changes");
  const decideAdProposal = useBooksAction("decide-ad-proposal");

  useEffect(() => {
    if (!companyId) return;
    let alive = true;
    void loadOverview({ companyId })
      .then((data) => {
        if (alive) setOv(data as OverviewData);
      })
      .catch((err) => {
        if (alive) setMsg({ text: errorText(err), tone: "danger" });
      });
    return () => {
      alive = false;
    };
  }, [companyId, rev]);

  // New book form
  const [newTitle, setNewTitle] = useState("");
  const [newPenNameId, setNewPenNameId] = useState("");
  const [newFormat, setNewFormat] = useState<BookFormat>("comic");
  const [newTrim, setNewTrim] = useState("6.625x10.25");
  const [newSeriesId, setNewSeriesId] = useState("");
  const [newCanvasId, setNewCanvasId] = useState("");
  const [spawnOnCreate, setSpawnOnCreate] = useState(true);

  // Series & Bundle forms
  const [serTitle, setSerTitle] = useState("");
  const [serFormat, setSerFormat] = useState<BookFormat>("comic");
  const [serTarget, setSerTarget] = useState("3");
  const [bundleTitle, setBundleTitle] = useState("");
  const [bundleIds, setBundleIds] = useState<string[]>([]);

  // Research form
  const [resNiche, setResNiche] = useState("");
  const [resFormat, setResFormat] = useState<BookFormat>("comic");
  const [resDemand, setResDemand] = useState("75");
  const [resComp, setResComp] = useState("68");
  const [resProfit, setResProfit] = useState("72");
  const [resGaps, setResGaps] = useState("");

  // Imprint form
  const [impName, setImpName] = useState("");
  const [impPen, setImpPen] = useState("");
  const [impMarket, setImpMarket] = useState<KdpMarketplace>("US");

  // KDP CSV & Connector + Phase 2 live miners & Amazon Ads
  const [csvText, setCsvText] = useState("");
  const [adsCsvText, setAdsCsvText] = useState("");
  const [connDraft, setConnDraft] = useState<Partial<KdpConnectorConfig> | null>(null);
  const [kwSeed, setKwSeed] = useState("");
  const [kwMarket, setKwMarket] = useState<KdpMarketplace>("US");
  const [kwResult, setKwResult] = useState<{ suggestions: string[]; packedSlots: string[]; source: string } | null>(null);
  const [rankAsin, setRankAsin] = useState("");
  const [rankBsr, setRankBsr] = useState("");

  if (!companyId) return <Page title="Books & KDP" description="Select a company to manage your publishing catalog.">{null}</Page>;

  const refresh = () => setRev((n) => n + 1);

  async function handleCreateBook() {
    if (!newTitle.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const out = (await createBook({
        companyId,
        title: newTitle.trim(),
        ...(newPenNameId ? { penNameId: newPenNameId } : {}),
        format: newFormat,
        trimSize: newTrim,
        seriesId: newSeriesId || undefined,
        canvasBoardId: newCanvasId.trim() || undefined,
        spawnPipeline: spawnOnCreate,
      })) as { book: BookRecord; pipeline?: { issueIds: string[] } | null };
      setNewTitle("");
      setNewCanvasId("");
      refresh();
      setOpenBookId(out.book.id);
      setMsg({
        text: `Created "${out.book.title}"${out.pipeline ? ` and spawned ${out.pipeline.issueIds.length} agent issues.` : "."}`,
        tone: "success",
      });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateSeries() {
    if (!serTitle.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await createSeries({ companyId, title: serTitle.trim(), format: serFormat, targetBooks: Number.parseInt(serTarget, 10) || 3 });
      setSerTitle("");
      refresh();
      setMsg({ text: "Series created.", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateBundle() {
    if (!bundleTitle.trim() || bundleIds.length < 2) return;
    setBusy(true);
    setMsg(null);
    try {
      const out = (await createBook({
        companyId,
        title: bundleTitle.trim(),
        format: "bundle",
        bundleBookIds: bundleIds,
        spawnPipeline: true,
      })) as { book: BookRecord };
      setBundleTitle("");
      setBundleIds([]);
      refresh();
      setOpenBookId(out.book.id);
      setMsg({ text: `Created Box Set Bundle "${out.book.title}".`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveResearch() {
    if (!resNiche.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await saveResearch({
        companyId,
        niche: resNiche.trim(),
        format: resFormat,
        demandScore: Number(resDemand) || 50,
        competitionScore: Number(resComp) || 50,
        profitScore: Number(resProfit) || 50,
        reviewGaps: resGaps.trim(),
        status: "validated",
      });
      setResNiche("");
      setResGaps("");
      refresh();
      setMsg({ text: "Saved niche scorecard.", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handlePromoteResearch(researchId: string) {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await promoteResearch({ companyId, researchId, spawnPipeline: true })) as { book: BookRecord };
      refresh();
      setOpenBookId(out.book.id);
      setMsg({ text: `Promoted niche into "${out.book.title}" with agent pipeline.`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleImportCsv() {
    if (!csvText.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const out = (await importRoyalties({ companyId, csvText })) as { inserted: number; matchedBooks: number };
      setCsvText("");
      refresh();
      setMsg({ text: `Imported ${out.inserted} KDP royalty/KENP rows (${out.matchedBooks} matched to catalog).`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveConnector() {
    if (!ov) return;
    setBusy(true);
    setMsg(null);
    try {
      await saveConnector({ companyId, ...(connDraft ?? ov.connector) });
      setConnDraft(null);
      refresh();
      setMsg({ text: "Saved Amazon KDP connector settings.", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleMineKeywords() {
    if (!kwSeed.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const out = (await mineKeywords({ companyId, seed: kwSeed.trim(), marketplace: kwMarket })) as { suggestions: string[]; packedSlots: string[]; source: string };
      setKwResult(out);
      if (!resNiche.trim()) setResNiche(kwSeed.trim());
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleTrackRank() {
    if (!rankAsin.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await trackRank({
        companyId,
        asin: rankAsin.trim(),
        marketplace: conn?.defaultMarketplace ?? "US",
        ...(rankBsr.trim() ? { bsr: Number.parseInt(rankBsr, 10) } : {}),
      });
      setRankAsin("");
      setRankBsr("");
      refresh();
      setMsg({ text: "Recorded ASIN rank snapshot.", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncAds(fromApi: boolean) {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await syncAmazonAds({ companyId, ...(fromApi ? {} : { csvText: adsCsvText }) })) as { mode: string; imported: number; matchedBooks: number };
      if (!fromApi) setAdsCsvText("");
      refresh();
      setMsg({ text: `Synced ${out.imported} Amazon Ads campaign(s) via ${out.mode} (${out.matchedBooks} matched to catalog).`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleProposeAds() {
    setBusy(true);
    setMsg(null);
    try {
      const out = (await proposeAdChanges({ companyId })) as { proposed: number };
      refresh();
      setMsg({
        text: out.proposed ? `Generated ${out.proposed} governed Amazon Ads proposal(s) for human review.` : "No new ad proposals needed right now.",
        tone: "success",
      });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleDecideProposal(proposalId: string, decision: "approved" | "rejected") {
    setBusy(true);
    setMsg(null);
    try {
      await decideAdProposal({ companyId, proposalId, decision });
      refresh();
      setMsg({ text: `Proposal ${decision}.`, tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateImprint() {
    if (!impName.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await createImprint({ companyId, name: impName.trim(), penName: impPen.trim(), defaultMarketplace: impMarket });
      setImpName("");
      setImpPen("");
      refresh();
      setMsg({ text: "Imprint created.", tone: "success" });
    } catch (e) {
      setMsg({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  const books = (ov?.books ?? []).filter((b) => !formatFilter || b.format === formatFilter);
  const conn = connDraft ? { ...ov?.connector, ...connDraft } : ov?.connector;

  return (
    <Page
      title="Books & Amazon KDP"
      description="Agent-operated publishing house — comics, illustrated books, non-fiction, fiction series, box-set bundles & KDP P&L"
    >
      <ModuleOffBanner companyId={companyId} pluginKey={PLUGIN_ID} />
      {msg ? <PageMessage tone={msg.tone} message={msg.text} /> : null}

      {openBookId ? (
        <BookWorkbench companyId={companyId} bookId={openBookId} onBack={() => setOpenBookId(null)} onChanged={refresh} />
      ) : penNameParam ? (
        <PenNameProfilePage
          companyId={companyId}
          penNameId={penNameParam}
          books={ov?.books ?? []}
          imprints={ov?.imprints ?? []}
          onBack={() => navigation.navigate("/books?tab=pen-names")}
          onOpenBook={setOpenBookId}
          onChanged={refresh}
        />
      ) : (
        <>
          <Tabs
            active={tab}
            onChange={(id) => setTab(id as TabId)}
            tabs={[
              { id: "dashboard", label: "Dashboard" },
              { id: "catalog", label: `Catalog (${ov?.books.length ?? 0})` },
              { id: "series", label: `Series & Bundles (${ov?.series.length ?? 0})` },
              { id: "research", label: `Research Lab (${ov?.research.length ?? 0})` },
              { id: "kdp", label: "Amazon KDP & Royalties" },
              { id: "pen-names", label: `Pen names & imprints (${(ov?.penNames.length ?? 0) + (ov?.imprints.length ?? 0)})` },
            ]}
          />

          {tab === "dashboard" && ov ? (
            <div style={{ display: "grid", gap: 16 }}>
              <MetricRow>
                <MetricCard label="KDP Revenue (Royalties + KENP)" value={money(ov.pnl.totalRevenueCents)} />
                <MetricCard label="Amazon Ad Spend" value={money(ov.pnl.totalAdSpendCents)} />
                <MetricCard label="Real ACoS" value={ov.pnl.realAcosPct !== null ? `${ov.pnl.realAcosPct}%` : "—"} />
                <MetricCard label="Net Profit" value={money(ov.pnl.netProfitCents)} />
                <MetricCard label="Catalog (Live / Total)" value={`${ov.byStatus.live ?? 0} / ${ov.books.length}`} />
                <MetricCard label="Units / KENP Pages" value={`${ov.pnl.totalUnits} / ${ov.pnl.totalKenpRead.toLocaleString()}`} />
              </MetricRow>

              <Section title="Recent Books & Active Production">
                {ov.books.length === 0 ? (
                  <EmptyState
                    title="Start your Amazon KDP catalog"
                    description="Create a book or comic series here — or drop a Book card on Planning Canvas and tell an agent to build the series."
                    action={<Button onClick={() => setTab("catalog")}>Create first book</Button>}
                  />
                ) : (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 12 }}>
                    {ov.books.slice(0, 8).map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => setOpenBookId(b.id)}
                        style={{ ...card, textAlign: "left", cursor: "pointer", color: "inherit" }}
                      >
                        <div style={{ ...row, justifyContent: "space-between" }}>
                          <strong>{b.title}</strong>
                          <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 99, border: "1px solid var(--border)" }}>{b.status}</span>
                        </div>
                        <div style={muted}>{b.format} · {b.trimSize} · {b.targetPages}p · {b.authorName || "No author yet"}</div>
                        <div style={muted}>
                          eBook {money(b.ebookPriceCents)} · Print {money(b.listPriceCents)}{b.asin ? ` · ASIN ${b.asin}` : ""}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </Section>
            </div>
          ) : null}

          {tab === "catalog" ? (
            <div style={{ display: "grid", gap: 14 }}>
              <div style={card}>
                <strong>New Book / Comic / Illustrated Title</strong>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 10 }}>
                  <Field label="Title"><Input value={newTitle} placeholder="The Golden Age of Athens" onChange={(e) => setNewTitle(e.target.value)} /></Field>
                  <Field label="Pen name">
                    <PenNameSelect companyId={companyId} penNames={ov?.penNames ?? []} value={newPenNameId} onChange={setNewPenNameId} onCreated={refresh} />
                  </Field>
                  <Field label="Format">
                    <Select value={newFormat} onChange={(e) => setNewFormat(e.target.value as BookFormat)}>
                      {BOOK_FORMATS.filter((f) => f !== "bundle").map((f) => <option key={f} value={f}>{f}</option>)}
                    </Select>
                  </Field>
                  <Field label="KDP Trim Size">
                    <Select value={newTrim} onChange={(e) => setNewTrim(e.target.value)}>
                      {KDP_TRIM_SIZES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                    </Select>
                  </Field>
                  <Field label="Series (optional)">
                    <Select value={newSeriesId} onChange={(e) => setNewSeriesId(e.target.value)}>
                      <option value="">Standalone</option>
                      {(ov?.series ?? []).map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
                    </Select>
                  </Field>
                  <Field label="Planning Canvas Board ID (optional)">
                    <Input value={newCanvasId} placeholder="Link board where planned" onChange={(e) => setNewCanvasId(e.target.value)} />
                  </Field>
                </div>
                <div style={row}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                    <input type="checkbox" checked={spawnOnCreate} onChange={(e) => setSpawnOnCreate(e.target.checked)} />
                    Auto-spawn 5-stage Agent Pipeline in Paperclip Projects
                  </label>
                  <Button disabled={busy || !newTitle.trim()} onClick={() => void handleCreateBook()}>Create Book</Button>
                </div>
              </div>

              <div style={row}>
                <Select value={formatFilter} onChange={(e) => setFormatFilter(e.target.value)} style={{ width: 180 }}>
                  <option value="">All formats</option>
                  {BOOK_FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
                </Select>
                <span style={muted}>{books.length} title(s)</span>
              </div>

              <div style={{ display: "grid", gap: 8 }}>
                {books.map((b) => (
                  <div key={b.id} style={{ ...card, gridTemplateColumns: "1fr auto", alignItems: "center" }}>
                    <div>
                      <strong>{b.title}</strong> <span style={muted}>({b.format} · {b.status})</span>
                      <div style={muted}>{b.authorName || "No author"} · {b.trimSize} · {b.targetPages}p · {b.categories.length}/3 cats · {b.keywords.length}/7 kws</div>
                    </div>
                    <Button variant="secondary" onClick={() => setOpenBookId(b.id)}>Open Workbench</Button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {tab === "series" ? (
            <div style={{ display: "grid", gap: 14 }}>
              <div style={card}>
                <strong>New Book Series</strong>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 10 }}>
                  <Field label="Series Title"><Input value={serTitle} placeholder="Ancient Civilizations Illustrated" onChange={(e) => setSerTitle(e.target.value)} /></Field>
                  <Field label="Format">
                    <Select value={serFormat} onChange={(e) => setSerFormat(e.target.value as BookFormat)}>
                      {BOOK_FORMATS.filter((f) => f !== "bundle").map((f) => <option key={f} value={f}>{f}</option>)}
                    </Select>
                  </Field>
                  <Field label="Target Books"><Input type="number" value={serTarget} onChange={(e) => setSerTarget(e.target.value)} /></Field>
                </div>
                <div><Button disabled={busy || !serTitle.trim()} onClick={() => void handleCreateSeries()}>Create Series</Button></div>
              </div>

              <div style={card}>
                <strong>Compile Box Set / Omnibus Bundle</strong>
                <Field label="Bundle Title"><Input value={bundleTitle} placeholder="Ancient Civilizations Box Set (Books 1–3)" onChange={(e) => setBundleTitle(e.target.value)} /></Field>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(ov?.books ?? []).filter((b) => b.format !== "bundle").map((b) => {
                    const checked = bundleIds.includes(b.id);
                    return (
                      <label key={b.id} style={{ fontSize: 12, padding: "4px 8px", borderRadius: 8, border: "1px solid var(--border)", display: "inline-flex", gap: 6, alignItems: "center" }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => setBundleIds((cur) => (checked ? cur.filter((x) => x !== b.id) : [...cur, b.id]))}
                        />
                        {b.title}
                      </label>
                    );
                  })}
                </div>
                <div>
                  <Button disabled={busy || !bundleTitle.trim() || bundleIds.length < 2} onClick={() => void handleCreateBundle()}>
                    Create Bundle ({bundleIds.length} books selected)
                  </Button>
                </div>
              </div>

              {(ov?.series ?? []).map((s) => {
                const members = (ov?.books ?? []).filter((b) => b.seriesId === s.id);
                const funnel = (ov?.seriesFunnels ?? []).find((f) => f.seriesId === s.id);
                return (
                  <div key={s.id} ref={scrollIntoViewRef(s.id === seriesParam)} style={{ ...card, ...highlight(s.id === seriesParam) }}>
                    <div style={{ ...row, justifyContent: "space-between" }}>
                      <strong>{s.title}</strong>
                      <span style={muted}>
                        {s.format} · {members.length}/{s.targetBooks} books
                        {funnel && funnel.totalSeriesRevenueCents > 0 ? ` · Series Rev ${money(funnel.totalSeriesRevenueCents)} · Reader LTV ${money(funnel.estReaderLtvCents)}` : ""}
                      </span>
                    </div>
                    {s.description ? <div style={muted}>{s.description}</div> : null}
                    {funnel && funnel.steps.length > 0 ? (
                      <div style={{ display: "grid", gap: 4 }}>
                        {funnel.steps.map((st) => (
                          <div key={st.bookId} style={{ ...row, justifyContent: "space-between", fontSize: 12 }}>
                            <span>Book {st.order}: <strong>{st.title}</strong> ({st.status})</span>
                            <span style={muted}>
                              {st.unitsSold} units · {st.kenpRead} KENP · {money(st.revenueCents)}
                              {st.readThroughFromPrevPct !== null ? ` · ${st.readThroughFromPrevPct}% read-through` : ""}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {funnel && funnel.recommendations.length > 0 ? (
                      <div style={{ fontSize: 12, color: "#d97706" }}>{funnel.recommendations.join(" · ")}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {tab === "research" ? (
            <div style={{ display: "grid", gap: 14 }}>
              <div style={card}>
                <strong>Live Amazon Buyer Keyword Miner (Free Autocomplete + 7-Slot KDP Packer)</strong>
                <div style={row}>
                  <Input value={kwSeed} placeholder="e.g. ancient greece comic for kids" onChange={(e) => setKwSeed(e.target.value)} style={{ flex: "1 1 240px" }} />
                  <Select value={kwMarket} onChange={(e) => setKwMarket(e.target.value as KdpMarketplace)} style={{ width: 90 }}>
                    {KDP_MARKETPLACES.map((m) => <option key={m} value={m}>{m}</option>)}
                  </Select>
                  <Button disabled={busy || !kwSeed.trim()} onClick={() => void handleMineKeywords()}>Mine Amazon Keywords</Button>
                </div>
                {kwResult ? (
                  <div style={{ display: "grid", gap: 6, fontSize: 12.5 }}>
                    <div style={muted}>Source: {kwResult.source} · {kwResult.suggestions.length} live buyer suggestions → {kwResult.packedSlots.length}/7 KDP backend slots:</div>
                    <div style={{ display: "grid", gap: 4 }}>
                      {kwResult.packedSlots.map((slot, idx) => (
                        <div key={idx} style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border)", fontFamily: "monospace", fontSize: 12 }}>
                          Slot {idx + 1} ({slot.length}/50): {slot}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>

              <div style={card}>
                <strong>Log Niche / Category / Competitor Scorecard</strong>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 10 }}>
                  <Field label="Niche / Book Idea"><Input value={resNiche} placeholder="7th Grade Ancient History Comics" onChange={(e) => setResNiche(e.target.value)} /></Field>
                  <Field label="Format">
                    <Select value={resFormat} onChange={(e) => setResFormat(e.target.value as BookFormat)}>
                      {BOOK_FORMATS.filter((f) => f !== "bundle").map((f) => <option key={f} value={f}>{f}</option>)}
                    </Select>
                  </Field>
                  <Field label="Demand (0–100)"><Input type="number" value={resDemand} onChange={(e) => setResDemand(e.target.value)} /></Field>
                  <Field label="Winnability (0–100)"><Input type="number" value={resComp} onChange={(e) => setResComp(e.target.value)} /></Field>
                  <Field label="Profitability (0–100)"><Input type="number" value={resProfit} onChange={(e) => setResProfit(e.target.value)} /></Field>
                </div>
                <Field label="Competitor 1–3★ Review Gaps (what readers complain is missing)">
                  <Input value={resGaps} placeholder="Outdated textbooks, tiny text, no visual storytelling for middle schoolers" onChange={(e) => setResGaps(e.target.value)} />
                </Field>
                <div><Button disabled={busy || !resNiche.trim()} onClick={() => void handleSaveResearch()}>Save Niche Scorecard</Button></div>
              </div>

              {(ov?.research ?? []).map((r) => (
                <div key={r.id} ref={scrollIntoViewRef(r.id === researchParam)} style={{ ...card, gridTemplateColumns: "1fr auto", alignItems: "center", ...highlight(r.id === researchParam) }}>
                  <div>
                    <strong>{r.niche}</strong> <span style={muted}>({r.format} · {r.marketplace} · {r.status})</span>
                    <div style={muted}>Demand {r.demandScore} · Winnability {r.competitionScore} · Profit {r.profitScore}{r.reviewGaps ? ` · Gap: ${r.reviewGaps}` : ""}</div>
                  </div>
                  {r.promotedBookId ? (
                    <Button variant="secondary" onClick={() => setOpenBookId(r.promotedBookId)}>Open Book</Button>
                  ) : (
                    <Button disabled={busy} onClick={() => void handlePromoteResearch(r.id)}>Promote to Book + Pipeline</Button>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {tab === "kdp" && conn ? (
            <div style={{ display: "grid", gap: 14 }}>
              <div style={card}>
                <div style={{ ...row, justifyContent: "space-between" }}>
                  <strong>Amazon KDP 3-Layer Connector Settings</strong>
                  <a
                    {...navigation.linkProps("/settings/plugins")}
                    style={{ fontSize: 12, color: "var(--primary)", textDecoration: "underline" }}
                  >
                    Open Plugin Settings (Paperclip Secret Pickers) →
                  </a>
                </div>
                <div style={muted}>
                  Layer 1: KDP Royalties & KENP CSV/TSV Sync · Layer 2: pib-browser Draft Assist (human clicks final Publish; honors 3-books/day safety cap) · Layer 3: Amazon Ads API (plugin-ads) & Market Research API.
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))", gap: 10 }}>
                  <Field label="KDP Account Label"><Input value={conn.kdpAccountLabel ?? ""} placeholder="PiB Publishing KDP" onChange={(e) => setConnDraft({ ...conn, kdpAccountLabel: e.target.value })} /></Field>
                  <Field label="Default Marketplace">
                    <Select value={conn.defaultMarketplace ?? "US"} onChange={(e) => setConnDraft({ ...conn, defaultMarketplace: e.target.value as KdpMarketplace })}>
                      {KDP_MARKETPLACES.map((m) => <option key={m} value={m}>{m}</option>)}
                    </Select>
                  </Field>
                  <Field label="Market Research Provider">
                    <Select value={conn.researchProvider ?? "manual"} onChange={(e) => setConnDraft({ ...conn, researchProvider: e.target.value as KdpConnectorConfig["researchProvider"] })}>
                      <option value="manual">Manual / Free Amazon Autocomplete</option>
                      <option value="keepa">Keepa API</option>
                      <option value="rainforest">Rainforest API</option>
                      <option value="dataforseo">DataForSEO Amazon Labs</option>
                    </Select>
                  </Field>
                  <Field label="Research API Key Secret Ref"><Input value={conn.researchApiKeyRef ?? ""} placeholder="secret-ref (optional)" onChange={(e) => setConnDraft({ ...conn, researchApiKeyRef: e.target.value })} /></Field>
                  <Field label="Amazon Ads Region">
                    <Select value={conn.amazonAdsRegion ?? "NA"} onChange={(e) => setConnDraft({ ...conn, amazonAdsRegion: e.target.value as "NA" | "EU" | "FE" })}>
                      <option value="NA">North America (NA)</option>
                      <option value="EU">Europe (EU)</option>
                      <option value="FE">Far East (FE)</option>
                    </Select>
                  </Field>
                  <Field label="Amazon Ads Profile ID"><Input value={conn.amazonAdsProfileId ?? ""} placeholder="Profile ID" onChange={(e) => setConnDraft({ ...conn, amazonAdsProfileId: e.target.value })} /></Field>
                  <Field label="Amazon LWA Client ID"><Input value={conn.amazonAdsClientId ?? ""} placeholder="amzn1.application-oa2-client..." onChange={(e) => setConnDraft({ ...conn, amazonAdsClientId: e.target.value })} /></Field>
                  <Field label="Amazon LWA Secret Ref"><Input value={conn.amazonAdsRefreshTokenRef ?? ""} placeholder="secret-ref for LWA refresh token" onChange={(e) => setConnDraft({ ...conn, amazonAdsRefreshTokenRef: e.target.value })} /></Field>
                  <Field label={`Daily Publish Safety Cap (${ov?.dailyDraftsUsed ?? 0}/${conn.dailyPublishCap ?? 3} used today)`}>
                    <Input type="number" min={1} max={3} value={String(conn.dailyPublishCap ?? 3)} onChange={(e) => setConnDraft({ ...conn, dailyPublishCap: Number(e.target.value) || 3 })} />
                  </Field>
                </div>
                <div style={row}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                    <input type="checkbox" checked={Boolean(conn.browserAssistEnabled)} onChange={(e) => setConnDraft({ ...conn, browserAssistEnabled: e.target.checked })} />
                    Enable pib-browser KDP Draft Assist (stage drafts only)
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                    <input type="checkbox" checked={Boolean(conn.autoRankSync)} onChange={(e) => setConnDraft({ ...conn, autoRankSync: e.target.checked })} />
                    Daily automated BSR rank sync
                  </label>
                  <Button disabled={busy} onClick={() => void handleSaveConnector()}>Save KDP Settings</Button>
                </div>
              </div>

              <div style={card}>
                <div style={{ ...row, justifyContent: "space-between" }}>
                  <strong>Amazon Ads Campaigns &amp; Governed Proposals ({ov?.adCampaigns.length ?? 0} campaigns · {(ov?.adProposals ?? []).filter((p) => p.status === "in_review").length} pending review)</strong>
                  <div style={row}>
                    <Button variant="secondary" disabled={busy} onClick={() => void handleSyncAds(true)}>Sync Live Amazon Ads API</Button>
                    <Button disabled={busy} onClick={() => void handleProposeAds()}>Analyze Real ACoS &amp; Propose</Button>
                  </div>
                </div>
                <textarea
                  rows={3}
                  value={adsCsvText}
                  onChange={(e) => setAdsCsvText(e.target.value)}
                  placeholder="Or paste Amazon Ads Campaign Manager CSV: Campaign ID,Campaign Name,ASIN,State,Budget,Impressions,Clicks,Spend,Sales,Orders,KENP"
                  style={{ width: "100%", boxSizing: "border-box", fontFamily: "monospace", fontSize: 12, padding: 8, borderRadius: 8, border: "1px solid var(--border)", background: "transparent", color: "inherit" }}
                />
                <div><Button variant="secondary" disabled={busy || !adsCsvText.trim()} onClick={() => void handleSyncAds(false)}>Import Amazon Ads CSV</Button></div>
                {(ov?.adProposals ?? []).slice(0, 10).map((pr) => (
                  <div key={pr.id} style={{ padding: 10, borderRadius: 8, border: "1px solid var(--border)", display: "grid", gap: 6 }}>
                    <div style={{ ...row, justifyContent: "space-between" }}>
                      <strong>{pr.title}</strong>
                      <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 99, border: "1px solid var(--border)" }}>{pr.status}</span>
                    </div>
                    <div style={muted}>{pr.rationale}</div>
                    {pr.status === "in_review" ? (
                      <div style={row}>
                        <Button style={{ height: 28, fontSize: 12 }} disabled={busy} onClick={() => void handleDecideProposal(pr.id, "approved")}>Approve</Button>
                        <Button variant="secondary" style={{ height: 28, fontSize: 12 }} disabled={busy} onClick={() => void handleDecideProposal(pr.id, "rejected")}>Reject</Button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>

              <div style={card}>
                <strong>ASIN BSR &amp; Sales Velocity Rank Tracker</strong>
                <div style={row}>
                  <Input value={rankAsin} placeholder="ASIN (e.g. B0...)" onChange={(e) => setRankAsin(e.target.value)} style={{ width: 170 }} />
                  <Input type="number" value={rankBsr} placeholder="BSR (leave blank for Keepa/Rainforest)" onChange={(e) => setRankBsr(e.target.value)} style={{ width: 240 }} />
                  <Button variant="secondary" disabled={busy || !rankAsin.trim()} onClick={() => void handleTrackRank()}>Track ASIN Rank</Button>
                </div>
                {(ov?.rankSnapshots ?? []).slice(0, 10).map((s) => (
                  <div key={s.id} style={{ ...row, justifyContent: "space-between", fontSize: 12.5, borderTop: "1px solid var(--border)", paddingTop: 6 }}>
                    <span><strong>{s.asin}</strong> ({s.marketplace}) · BSR {s.bsr ? `#${s.bsr.toLocaleString()}` : "—"} · Est. {s.estDailyUnits}/day</span>
                    <span style={muted}>{s.rating ? `${s.rating}★ (${s.reviewCount})` : ""} · {s.source} · {s.capturedAt.slice(0, 10)}</span>
                  </div>
                ))}
              </div>

              <div style={card}>
                <strong>Import Amazon KDP Orders / Royalties / KENP CSV</strong>
                <textarea
                  rows={5}
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  placeholder="Date,Title,ASIN,Marketplace,Format,Net Units,KENP Read,Royalty,Ad Spend,Currency&#10;2026-12-08,The Golden Age of Athens,B0EXAMPLE1,US,Paperback,14,0,58.80,14.20,USD"
                  style={{ width: "100%", boxSizing: "border-box", fontFamily: "monospace", fontSize: 12, padding: 8, borderRadius: 8, border: "1px solid var(--border)", background: "transparent", color: "inherit" }}
                />
                <div><Button disabled={busy || !csvText.trim()} onClick={() => void handleImportCsv()}>Import KDP Report</Button></div>
              </div>

              {(ov?.royalties.length ?? 0) > 0 ? (
                <div style={card}>
                  <strong>Recent KDP Royalty & KENP Entries ({ov!.royalties.length})</strong>
                  {ov!.royalties.slice(0, 20).map((r) => (
                    <div key={r.id} style={{ ...row, justifyContent: "space-between", fontSize: 12.5, borderTop: "1px solid var(--border)", paddingTop: 6 }}>
                      <span>{r.periodDate} · <strong>{r.title || r.asin}</strong> ({r.edition} · {r.marketplace})</span>
                      <span>Units {r.unitsSold} · KENP {r.kenpRead} · Rev {money(r.royaltyCents + r.kenpPayoutCents)} · Ads {money(r.adSpendCents)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {tab === "pen-names" ? (
            <PenNameCards companyId={companyId} penNames={ov?.penNames ?? []} imprints={ov?.imprints ?? []} onChanged={refresh} onError={(text) => setMsg({ text, tone: "danger" })}>
              <div style={card}>
                <strong>New Imprint</strong>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 10 }}>
                  <Field label="Imprint Name"><Input value={impName} placeholder="Chronicle Press" onChange={(e) => setImpName(e.target.value)} /></Field>
                  <Field label="Pen Name"><Input value={impPen} placeholder="A. Vance" onChange={(e) => setImpPen(e.target.value)} /></Field>
                  <Field label="Default Marketplace">
                    <Select value={impMarket} onChange={(e) => setImpMarket(e.target.value as KdpMarketplace)}>
                      {KDP_MARKETPLACES.map((m) => <option key={m} value={m}>{m}</option>)}
                    </Select>
                  </Field>
                </div>
                <div><Button disabled={busy || !impName.trim()} onClick={() => void handleCreateImprint()}>Create Imprint</Button></div>
              </div>
              {(ov?.imprints ?? []).map((imp) => (
                <div key={imp.id} style={card}>
                  <strong>{imp.name}</strong> <span style={muted}>Pen name: {imp.penName || "—"} · {imp.defaultMarketplace} ({imp.defaultCurrency})</span>
                  {imp.tagline ? <div style={muted}>{imp.tagline}</div> : null}
                </div>
              ))}
            </PenNameCards>
          ) : null}
        </>
      )}
    </Page>
  );
}

export function BooksSidebar(props: PluginSidebarProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="sidebar">
      <BooksSidebarEntry {...props} />
    </AccessGate>
  );
}

function BooksSidebarEntry({ context }: PluginSidebarProps) {
  const enabled = useModuleEnabled(context.companyId, PLUGIN_ID);
  const grouped = useGroupedNav(PLUGIN_ID, context.companyId);
  const navigation = useHostNavigation();
  if (enabled === false || grouped !== false) return null;
  const href = navigation.resolveHref("/books");
  const isActive = typeof window !== "undefined" && window.location.pathname === href;
  return (
    <a
      {...navigation.linkProps("/books")}
      aria-current={isActive ? "page" : undefined}
      className={[
        "flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 text-(length:--text-compact) font-medium transition-colors",
        isActive ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      ].join(" ")}
      style={{ textDecoration: "none" }}
    >
      <span aria-hidden="true" className="relative shrink-0">
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
        </svg>
      </span>
      <span className="flex-1 truncate">Books & KDP</span>
    </a>
  );
}

export { BookCanvasCard, NicheCanvasCard, PenNameCanvasCard, SeriesCanvasCard } from "./canvas-card.js";
