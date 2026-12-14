import { useEffect, useMemo, useState } from "react";
import { DataTable } from "@paperclipai/plugin-sdk/ui";
import { Button, CompactRows, EmptyState, Field, Input, ResponsiveGrid, Toolbar, errorText, tokens, useIsNarrow } from "@partnersinbiz/pib-plugin-ui";
import { Card, DeliveryNote, Drawer, Muted, Row, SmallButton, Status, TaxCodeSelect, Totals, dayInput, fmtDate, minorToInput, money, openBase64Pdf, statusLabel, taxShort, toMinor, useBilling } from "./parts.js";
import { EMPTY_PERCENT, KindToggle, LineSource, PercentageFields, lineBreakdown, percentAddParams, percentDraftOf, percentEditParams, percentProblem, viewSource, type PercentDraft } from "./percentage-line.js";
import type { QuoteDetail } from "./types.js";

/** The quote list. "+ Draft quote" is the page header's action; the empty state offers it only when the header does not. */
export function QuotesTab({ onOpenInvoice, openId, setOpenId, onCreate }: { onOpenInvoice: (id: string) => void; openId: string | null; setOpenId: (id: string | null) => void; onCreate: () => void }) {
  const { snapshot, scope, clientName } = useBilling();
  const narrow = useIsNarrow();
  const quotes = snapshot.quotes ?? [];
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const rows = useMemo(() => quotes.filter((quote) => !q || `${quote.number} ${quote.status} ${quote.customerName ?? ""}`.toLowerCase().includes(q)), [quotes, q]);
  const note = (status: string, pending: boolean, converted: boolean) => (pending ? "Waiting for send approval" : status === "accepted" && !converted ? "Accepted: convert to an invoice" : null);
  return (
    <div style={{ display: "grid", gap: 12 }}>
      {quotes.length > 0 ? <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search quotes…" /> : null}
      {quotes.length === 0 ? (
        <EmptyState title={scope ? `No quotes for ${clientName} yet` : "No quotes yet"} description="Draft a quote, ask for send approval, and convert it to an invoice when the customer accepts. A reply to a quote email becomes an issue for the Account Manager." action={<Button type="button" onClick={onCreate}>+ Draft quote</Button>} />
      ) : narrow ? (
        <CompactRows
          rows={rows}
          label="Quotes"
          title={(quote) => (quote.status === "draft" ? `Draft · ${quote.customerName ?? quote.customerRef}` : `${quote.number} · ${quote.customerName ?? quote.customerRef}`)}
          meta={(quote) => [quote.status === "draft" ? "Not sent yet" : statusLabel(quote.status), note(quote.status, Boolean(quote.pendingAction), Boolean(quote.convertedInvoiceId)), quote.validUntil ? `valid until ${fmtDate(quote.validUntil)}` : null].filter(Boolean).join(" · ")}
          trailing={(quote) => money(quote.totalMinor, quote.currency)}
          onOpen={(quote) => setOpenId(quote.id)}
          empty="No quotes match."
        />
      ) : (
        <DataTable
          columns={[
            { key: "number", header: "Number", render: (value, row) => <button type="button" onClick={() => setOpenId(String(row.id))} style={{ background: "none", border: 0, padding: 0, color: row.status === "draft" ? tokens.muted : tokens.fg, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>{row.status === "draft" ? "Draft" : String(value)}</button> },
            { key: "status", header: "Status", render: (value, row) => <div style={{ display: "grid", gap: 2 }}><Status status={String(value)} />{row.pendingAction ? <span style={{ fontSize: 12, color: tokens.muted }}>Waiting for send approval</span> : String(value) === "accepted" && !row.convertedInvoiceId ? <span style={{ fontSize: 12, color: tokens.muted }}>Convert to an invoice</span> : null}</div> },
            { key: "customer", header: "Customer" },
            { key: "total", header: "Total" },
            { key: "valid", header: "Valid until" },
            { key: "id", header: "", width: "80px", render: (_value, row) => <SmallButton onClick={() => setOpenId(String(row.id))}>Open</SmallButton> },
          ]}
          rows={rows.map((quote) => ({ ...quote, customer: quote.customerName ?? quote.customerRef, total: money(quote.totalMinor, quote.currency), valid: fmtDate(quote.validUntil) }))}
          emptyMessage="No quotes match."
        />
      )}
      {openId ? <QuoteDrawer quoteId={openId} onClose={() => setOpenId(null)} onOpenInvoice={(id) => { setOpenId(null); onOpenInvoice(id); }} /> : null}
    </div>
  );
}

function QuoteDrawer({ quoteId, onClose, onOpenInvoice }: { quoteId: string; onClose: () => void; onOpenInvoice: (id: string) => void }) {
  const { call, snapshot, run, say } = useBilling();
  const [detail, setDetail] = useState<QuoteDetail | null>(null);
  const [line, setLine] = useState({ description: "", quantity: "1", unit: "", taxCode: "" });
  const [lineKind, setLineKind] = useState<"fixed" | "percentage">("fixed");
  const [pct, setPct] = useState<PercentDraft>(EMPTY_PERCENT);
  const [editing, setEditing] = useState<string | null>(null);
  const [edit, setEdit] = useState({ description: "", quantity: "1", unit: "", taxCode: "" });
  const [editPct, setEditPct] = useState<PercentDraft>(EMPTY_PERCENT);
  const [validUntil, setValidUntil] = useState("");
  const [busy, setBusy] = useState(false);

  async function reload() {
    const next = await call<QuoteDetail>("billing.quote-detail", { quoteId });
    setDetail(next);
    setValidUntil(dayInput(next.quote.validUntil));
  }
  useEffect(() => {
    reload().catch((error: unknown) => say(errorText(error)));
  }, [quoteId]);

  async function act(work: () => Promise<unknown>, success: string) {
    setBusy(true);
    await run(async () => {
      await work();
      await reload();
    }, success);
    setBusy(false);
  }

  if (!detail) return <Drawer open title="Quote" onClose={onClose}><Muted>Loading…</Muted></Drawer>;
  const qt = detail.quote;
  const draft = qt.status === "draft";
  const editable = draft && qt.deliveryStatus !== "queued";
  const cur = qt.currency;
  const codes = snapshot.taxCodes;
  return (
    <Drawer
      open
      title={draft ? `Draft quote for ${qt.customerName ?? qt.customerRef}` : `Quote ${qt.number}`}
      subtitle={<><Status status={qt.status} /><span>{qt.customerName ?? qt.customerRef}</span><span>· Valid until {fmtDate(qt.validUntil)}</span>{qt.dealId ? <span>· linked to a CRM deal</span> : null}{qt.pendingAction ? <span>· Waiting on the send approval issue</span> : null}<DeliveryNote status={qt.deliveryStatus} error={qt.deliveryError} /></>}
      onClose={onClose}
      actions={<>
        <SmallButton onClick={() => void call<{ base64: string; filename: string }>("billing.document-pdf", { kind: "quote", id: qt.id }).then((r) => openBase64Pdf(r.base64, r.filename)).catch((e: unknown) => say(errorText(e)))}>Preview PDF</SmallButton>
        {(draft || qt.status === "sent") && !qt.pendingAction && qt.deliveryStatus !== "queued" ? <SmallButton variant="primary" disabled={busy || qt.totalMinor <= 0} onClick={() => void act(() => call("billing.request-quote-send", { quoteId: qt.id }), "Send approval issue opened")}>Request send</SmallButton> : null}
        {qt.deliveryStatus === "failed" ? <SmallButton onClick={() => void act(() => call("billing.retry-send", { kind: "quote", id: qt.id }), "Email queued again")}>Retry email</SmallButton> : null}
        {["draft", "sent", "expired", "declined"].includes(qt.status) ? <SmallButton onClick={() => void act(() => call("billing.set-quote-status", { quoteId: qt.id, status: "accepted" }), "Marked accepted")}>Accepted</SmallButton> : null}
        {["draft", "sent", "accepted"].includes(qt.status) ? <SmallButton onClick={() => void act(() => call("billing.set-quote-status", { quoteId: qt.id, status: "declined" }), "Marked declined")}>Declined</SmallButton> : null}
        {qt.status === "accepted" ? <SmallButton variant="primary" onClick={() => void run(async () => {
          const result = await call<{ invoice: { id: string } }>("billing.convert-quote", { quoteId: qt.id });
          onOpenInvoice(result.invoice.id);
        }, "Converted to a draft invoice")}>Convert to invoice</SmallButton> : null}
        {qt.convertedInvoiceId ? <SmallButton onClick={() => onOpenInvoice(qt.convertedInvoiceId!)}>Open invoice</SmallButton> : null}
      </>}
    >
      <Card title="Lines">
        {detail.lines.length === 0 ? <Muted>No lines yet.</Muted> : detail.lines.map((l) => editing === l.id ? (
          <div key={l.id} style={{ display: "grid", gap: 8, minWidth: 0 }}>
            <ResponsiveGrid columns="3fr 150px" narrowColumns={1} gap={6} alignItems="end">
              <Field label="Description"><Input value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></Field>
              <TaxCodeSelect value={edit.taxCode} onChange={(taxCode) => setEdit({ ...edit, taxCode })} allowDefault={`Default (${taxShort(qt.defaultTaxCode ?? null, codes)})`} />
            </ResponsiveGrid>
            {l.lineKind === "percentage" ? (
              <PercentageFields draft={editPct} onChange={setEditPct} cur={cur} kind="quote" documentId={qt.id} storedFile={l.hasSourceFile} storedFileName={l.sourceFileName} disabled={busy} />
            ) : (
              <ResponsiveGrid columns="70px 160px" narrowColumns={2} gap={6} alignItems="end">
                <Field label="Qty"><Input value={edit.quantity} onChange={(e) => setEdit({ ...edit, quantity: e.target.value })} /></Field>
                <Field label={qt.pricesIncludeVat ? "Unit (incl.)" : "Unit (excl.)"}><Input value={edit.unit} onChange={(e) => setEdit({ ...edit, unit: e.target.value })} /></Field>
              </ResponsiveGrid>
            )}
            <Row>
              <SmallButton variant="primary" onClick={() => {
                if (l.lineKind === "percentage") {
                  const problem = percentProblem(editPct, Boolean(l.hasSourceFile));
                  if (problem) { say(problem); return; }
                  void act(() => call("billing.update-quote-line", { quoteId: qt.id, lineId: l.id, description: edit.description, taxCode: edit.taxCode || null, ...percentEditParams(editPct) }).then(() => setEditing(null)), "Line changed");
                } else {
                  void act(() => call("billing.update-quote-line", { quoteId: qt.id, lineId: l.id, description: edit.description, quantity: Number(edit.quantity), unitAmountMinor: toMinor(edit.unit), taxCode: edit.taxCode || null }).then(() => setEditing(null)), "Line changed");
                }
              }}>Save</SmallButton>
              <SmallButton onClick={() => setEditing(null)}>Cancel</SmallButton>
            </Row>
          </div>
        ) : (
          <div key={l.id} style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 10, padding: "8px 10px", borderRadius: 8, background: tokens.secondary, fontSize: 13 }}>
            <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
              <span style={{ overflowWrap: "anywhere" }}>{l.description}</span>
              <span style={{ fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" }}>{lineBreakdown(l, cur, taxShort(l.taxCode, codes))}</span>
              <LineSource line={l} onView={() => viewSource(call, "billing.quote-line-source-file", qt.id, l.id)} />
            </div>
            <div style={{ display: "grid", gap: 4, justifyItems: "end" }}>
              <span style={{ fontVariantNumeric: "tabular-nums" }}>{money(qt.pricesIncludeVat ? l.grossMinor : l.netMinor, cur)}</span>
              {editable ? <Row style={{ gap: 4 }}>
                <SmallButton onClick={() => { setEditing(l.id); setEdit({ description: l.description, quantity: String(l.quantity), unit: minorToInput(l.unitAmountMinor), taxCode: l.taxCode ?? "" }); setEditPct(percentDraftOf(l)); }}>Edit</SmallButton>
                <SmallButton onClick={() => void act(() => call("billing.remove-quote-line", { quoteId: qt.id, lineId: l.id }), "Line removed")}>Remove</SmallButton>
              </Row> : null}
            </div>
          </div>
        ))}
        {editable ? (
          <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
            <KindToggle value={lineKind} onChange={setLineKind} />
            {lineKind === "percentage" ? (
              <>
                <ResponsiveGrid columns="3fr 150px" narrowColumns={1} gap={6} alignItems="end">
                  <Field label="Description"><Input value={line.description} onChange={(e) => setLine({ ...line, description: e.target.value })} placeholder="Profit share, Nov 2026" /></Field>
                  <TaxCodeSelect value={line.taxCode} onChange={(taxCode) => setLine({ ...line, taxCode })} allowDefault={`Default (${taxShort(qt.defaultTaxCode ?? null, codes)})`} />
                </ResponsiveGrid>
                <PercentageFields draft={pct} onChange={setPct} cur={cur} kind="quote" documentId={qt.id} disabled={busy} />
                <Row>
                  <SmallButton variant="primary" disabled={busy} onClick={() => {
                    const problem = percentProblem(pct);
                    if (problem) { say(problem); return; }
                    void act(async () => {
                      await call("billing.add-quote-line", { quoteId: qt.id, description: line.description, ...percentAddParams(pct), ...(line.taxCode ? { taxCode: line.taxCode } : {}) });
                      setPct(EMPTY_PERCENT);
                      setLine({ description: "", quantity: "1", unit: "", taxCode: line.taxCode });
                    }, "Line added");
                  }}>Add</SmallButton>
                </Row>
              </>
            ) : (
          <ResponsiveGrid columns="3fr 70px 120px 150px auto" narrowColumns={2} spanFirst gap={6} alignItems="end">
            <Field label="Description"><Input value={line.description} onChange={(e) => setLine({ ...line, description: e.target.value })} /></Field>
            <Field label="Qty"><Input value={line.quantity} onChange={(e) => setLine({ ...line, quantity: e.target.value })} /></Field>
            <Field label={qt.pricesIncludeVat ? "Unit (incl.)" : "Unit (excl.)"}><Input value={line.unit} onChange={(e) => setLine({ ...line, unit: e.target.value })} placeholder="0.00" /></Field>
            <TaxCodeSelect value={line.taxCode} onChange={(taxCode) => setLine({ ...line, taxCode })} allowDefault={`Default (${taxShort(qt.defaultTaxCode ?? null, codes)})`} />
            <SmallButton variant="primary" style={{ height: 36 }} disabled={busy} onClick={() => void act(async () => {
              await call("billing.add-quote-line", { quoteId: qt.id, description: line.description, quantity: Number(line.quantity || "1"), unitAmountMinor: toMinor(line.unit), ...(line.taxCode ? { taxCode: line.taxCode } : {}) });
              setLine({ description: "", quantity: "1", unit: "", taxCode: line.taxCode });
            }, "Line added")}>Add</SmallButton>
          </ResponsiveGrid>
            )}
          </div>
        ) : null}
        <Totals rows={[
          { label: "Subtotal (excl. VAT)", value: money(qt.subtotalMinor, cur) },
          { label: "VAT", value: money(qt.vatMinor, cur) },
          { label: "Total", value: money(qt.totalMinor, cur), strong: true },
        ]} />
      </Card>
      {editable ? (
        <Card title="Details">
          <Row style={{ alignItems: "end" }}>
            <Field label="Valid until"><Input type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} /></Field>
            <SmallButton variant="primary" style={{ height: 36 }} onClick={() => void act(() => call("billing.update-quote", { quoteId: qt.id, validUntil: validUntil || null }), "Quote saved")}>Save</SmallButton>
          </Row>
        </Card>
      ) : null}
      {detail.deliveries.length > 0 ? (
        <Card title="Emails">
          {detail.deliveries.map((d) => <Muted key={d.key}>{d.subject} · {d.status === "sent" ? `sent ${fmtDate(d.sentAt)}` : d.status === "failed" ? `failed: ${d.error ?? ""}` : "queued"}</Muted>)}
        </Card>
      ) : null}
      <Muted>Email goes to {detail.recipients.map((r) => r.email).join(", ") || "nobody yet: no email address was found for this customer"}.</Muted>
    </Drawer>
  );
}
