import { useEffect, useState } from "react";
import { DataTable } from "@paperclipai/plugin-sdk/ui";
import { Button, CircleCheck, EmptyState, Field, FileText, Input, Modal, Pill, Select, Timeline, TriangleAlert, errorText } from "@partnersinbiz/pib-plugin-ui";
import { statusTone } from "./series.js";
import { Card, Muted, Row, SmallButton, Status, fmtDate, minorToInput, money, openBase64Pdf, openUrl, today, toMinor, useBilling, words } from "./parts.js";
import type { PaymentsStatus, Pop } from "./types.js";

const BASIS: Record<string, string> = {
  number: "invoice number",
  thread: "reply to our invoice",
  sender: "sender's only open invoice",
  upload: "uploaded",
  agent: "an agent's request",
  partner: "partner workspace payment",
  manual: "picked by a person",
  none: "not matched",
};

function popFrom(pop: Pop): string {
  if (pop.source === "email") return `${pop.fromName ? `${pop.fromName} ` : ""}${pop.fromEmail ?? ""}${pop.subject ? ` — ${pop.subject}` : ""}`;
  if (pop.source === "agent") return `Agent: ${pop.snippet ?? "the customer says they paid"}`;
  if (pop.source === "partner") return `${pop.fromName ?? "Partner workspace"}: ${pop.snippet ?? "paid the bill in Paperclip"}`;
  return "Upload";
}

/** Credit notes (the Invoices tab's Credit notes section). */
export function CreditNotesSection({ onOpenInvoice }: { onOpenInvoice: (id: string) => void }) {
  const { snapshot, call, say } = useBilling();
  const notes = snapshot.creditNotes ?? [];
  return (
    <Card title="Credit notes" subtitle="A credit note lowers what an invoice owes; the rest stays with the customer as credit. Agents ask for one; a person issues it.">
      {notes.length === 0 ? <Muted>No credit notes yet. Issue one from a sent invoice (open it → Credit note).</Muted> : (
        <DataTable
          columns={[
            { key: "number", header: "Number" },
            { key: "invoice", header: "Invoice" },
            { key: "amount", header: "Amount" },
            { key: "status", header: "Status", render: (value) => <Status status={String(value)} /> },
            { key: "id", header: "", width: "150px", render: (_v, row) => (
              <Row style={{ gap: 4 }}>
                <SmallButton onClick={() => void call<{ base64: string; filename: string }>("billing.credit-note-pdf", { creditNoteId: String(row.id) }).then((r) => openBase64Pdf(r.base64, r.filename)).catch((e: unknown) => say(errorText(e)))}>PDF</SmallButton>
                <SmallButton onClick={() => onOpenInvoice(String(row.invoiceId))}>Invoice</SmallButton>
              </Row>
            ) },
          ]}
          rows={notes.map((n) => ({ ...n, number: n.number ?? "—", invoice: n.invoiceNumber ?? "", amount: money(n.amountMinor, n.currency ?? "ZAR") }))}
        />
      )}
    </Card>
  );
}

const EVENT_TONE: Record<string, "ok" | "info" | "warn" | "bad" | "neutral"> = { applied: "ok", ignored: "neutral", needs_attention: "warn", failed: "bad" };
const EVENT_LABEL: Record<string, string> = { applied: "Recorded", ignored: "Not about money", needs_attention: "Needs a person", failed: "Failed, the provider will retry" };

/** Online payments: which providers are on (and why the others are not), what needs a person, and the last confirmations. */
function OnlinePayments({ onOpenInvoice }: { onOpenInvoice: (id: string) => void }) {
  const { call, snapshot, say } = useBilling();
  const [status, setStatus] = useState<PaymentsStatus | null>(null);
  const known = snapshot.payments?.providers ?? [];
  useEffect(() => {
    let live = true;
    void call<PaymentsStatus>("billing.payments").then((r) => { if (live) setStatus(r); }).catch(() => { /* the card still shows the providers from the snapshot */ });
    return () => { live = false; };
  }, [snapshot]);
  const providers = (status?.providers ?? known).filter((p) => p.key !== "mock" || p.enabled);
  const attention = status?.attention ?? [];
  const events = status?.events ?? [];
  const anyOn = providers.some((p) => p.enabled);
  if (providers.length === 0) return null;
  const copy = (url: string) => void navigator.clipboard?.writeText(url).then(() => say("Copied")).catch(() => say(url));
  return (
    <Card title="Online payments" icon={attention.length ? TriangleAlert : undefined} tone={attention.length ? "warn" : undefined} strip={attention.length > 0} subtitle="Customers can pay an invoice by card or instant EFT from a link in the email. An invoice is marked paid only when the provider confirms the money. Paying by EFT stays the default.">
      <div style={{ display: "grid", gap: 6 }}>
        {providers.map((p) => (
          <Row key={p.key} style={{ justifyContent: "space-between", fontSize: 13, gap: 8 }}>
            <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
              <strong>{p.label}</strong> <Pill tone={p.enabled ? "ok" : "neutral"} dot size="sm">{p.enabled ? "On" : "Off"}</Pill>
              {p.blocker ? <span style={{ opacity: 0.8 }}> · {p.blocker}</span> : null}
            </span>
            {p.webhookUrl ? <SmallButton onClick={() => copy(p.webhookUrl!)}>Copy confirmation address</SmallButton> : null}
          </Row>
        ))}
        {!anyOn ? <Muted>No provider is on, so invoices go out with EFT details only. Setup lists the steps for each provider.</Muted> : null}
      </div>
      {attention.length > 0 ? (
        <div style={{ display: "grid", gap: 6 }}>
          <strong style={{ fontSize: 13 }}>Needs a person</strong>
          {attention.map((link) => (
            <Row key={link.id} style={{ justifyContent: "space-between", fontSize: 13, gap: 8 }}>
              <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{link.label} · {money(link.amountMinor, link.currency)}{link.lastError ? ` · ${link.lastError}` : ""}</span>
              <SmallButton onClick={() => onOpenInvoice(link.invoiceId)}>Open invoice</SmallButton>
            </Row>
          ))}
        </div>
      ) : null}
      {events.length > 0 ? (
        <Timeline dense limit={8} items={events.map((e) => ({
          id: e.key,
          at: e.at,
          title: `${words(e.provider)} · ${words(e.kind.replace(/[._]/g, " "))}`,
          detail: `${EVENT_LABEL[e.result] ?? e.result}${e.detail ? ` · ${e.detail}` : ""}`,
          tone: EVENT_TONE[e.result] ?? "neutral",
        }))} />
      ) : null}
    </Card>
  );
}

export function PaymentsTab({ onOpenInvoice }: { onOpenInvoice: (id: string) => void }) {
  const { snapshot, call, run, say, scope } = useBilling();
  const pops = snapshot.pops ?? [];
  const pending = pops.filter((p) => p.status === "pending");
  const done = pops.filter((p) => p.status !== "pending").slice(0, 50);
  const [confirming, setConfirming] = useState<Pop | null>(null);
  const [invoiceId, setInvoiceId] = useState("");
  const [amount, setAmount] = useState("");
  const [paidAt, setPaidAt] = useState(today());
  const openInvoices = snapshot.invoices.filter((i) => ["sent", "viewed", "overdue", "partially_paid", "payment_pending_verification"].includes(i.status));
  // Already paid: the proof can be tied to the payment on record, with no new money.
  const paidInvoices = snapshot.invoices.filter((i) => i.status === "paid" && !i.shared);
  const linking = snapshot.invoices.find((i) => i.id === invoiceId)?.status === "paid";
  const chooseInvoice = (id: string) => {
    setInvoiceId(id);
    const inv = snapshot.invoices.find((i) => i.id === id);
    if (inv && inv.status !== "paid") setAmount(minorToInput(confirming?.amountMinor ?? inv.outstandingMinor ?? 0));
  };
  const currencyOf = (id: string | null) => snapshot.invoices.find((i) => i.id === id)?.currency ?? snapshot.defaults?.currency ?? "ZAR";

  const view = (pop: Pop) => void call<{ url: string }>("billing.pop-file", { popId: pop.id }).then((r) => openUrl(r.url)).catch((e: unknown) => say(errorText(e)));

  const future = snapshot.futurePayments ?? [];

  return (
    <div style={{ display: "grid", gap: 14 }}>
      {future.length > 0 ? (
        <Card title="Payments dated in the future" icon={TriangleAlert} tone="warn" strip>
          <Muted>A payment counts from its date, so these are in no total yet. Money can't arrive before today: the date is probably wrong (often the day and month swapped on a bank statement). Check each one against the bank statement.</Muted>
          <div style={{ display: "grid", gap: 6 }}>
            {future.map((p) => (
              <Row key={p.invoiceId} style={{ justifyContent: "space-between", fontSize: 13 }}>
                <span style={{ minWidth: 0, overflowWrap: "anywhere" }}><strong>{p.number}</strong> · {p.customerName} · {money(p.amountMinor, p.currency)} dated {fmtDate(p.paidAt)}</span>
                <SmallButton onClick={() => onOpenInvoice(p.invoiceId)}>Open invoice</SmallButton>
              </Row>
            ))}
          </div>
        </Card>
      ) : null}
      <Card title={`Proof of payment to check (${pending.length})`} icon={FileText} tone={pending.length ? "warn" : "ok"} strip={pending.length > 0}>
        <Muted>Proofs of payment come in by email (the Mailbox), by upload, or from an agent when a customer says they paid. Billing never records money from a proof alone: check the bank, then confirm or reject.</Muted>
        {pending.length === 0 ? <EmptyState compact tone="ok" icon={CircleCheck} title="Nothing to check" description="Proofs of payment from the Mailbox, uploads and agents' payment checks land here." /> : (
          <DataTable
            columns={[
              { key: "received", header: "Received" },
              { key: "from", header: "From" },
              { key: "invoice", header: "Invoice", render: (_v, row) => row.invoiceId ? <SmallButton onClick={() => onOpenInvoice(String(row.invoiceId))}>{String(row.invoiceNumber ?? "Open")}</SmallButton> : <span>Not matched</span> },
              { key: "matched", header: "Matched by" },
              { key: "id", header: "", width: "260px", render: (_v, row) => {
                const pop = pending.find((p) => p.id === row.id)!;
                return (
                  <Row style={{ gap: 4 }}>
                    {pop.hasFile ? <SmallButton onClick={() => view(pop)}>View</SmallButton> : null}
                    <SmallButton variant="primary" onClick={() => {
                      setConfirming(pop);
                      setInvoiceId(pop.invoiceId ?? "");
                      const inv = snapshot.invoices.find((i) => i.id === pop.invoiceId);
                      setAmount(minorToInput(pop.amountMinor ?? inv?.outstandingMinor ?? 0));
                      setPaidAt(today());
                    }}>Money is in</SmallButton>
                    <SmallButton onClick={() => void run(() => call("billing.reject-pop", { popId: pop.id, reason: "Not in the bank" }), "Proof of payment rejected")}>Reject</SmallButton>
                  </Row>
                );
              } },
            ]}
            rows={pending.map((pop) => ({
              ...pop,
              received: fmtDate(pop.receivedAt),
              from: popFrom(pop),
              matched: BASIS[pop.matchBasis ?? "none"] ?? pop.matchBasis ?? "",
            }))}
          />
        )}
      </Card>

      {done.length > 0 ? (
        <Card title="Checked">
          <Timeline dense limit={20} items={done.map((pop) => ({
            id: pop.id,
            at: pop.receivedAt,
            title: `${pop.invoiceNumber ?? "Proof of payment"} · ${words(pop.status)}`,
            detail: `${pop.source === "agent" ? "Agent request" : pop.fromEmail ?? "Upload"}${pop.rejectReason ? ` · ${pop.rejectReason}` : ""}`,
            tone: statusTone(pop.status),
          }))} />
        </Card>
      ) : null}

      <OnlinePayments onOpenInvoice={onOpenInvoice} />

      {scope ? <ClientMoney /> : null}

      <Modal open={Boolean(confirming)} title="Confirm the payment" description={linking ? "Ties this proof to the payment already on the invoice. No new money is recorded." : "Records the money against the invoice. More than is owed stays with the customer as credit."} onClose={() => setConfirming(null)} footer={<>
        <Button type="button" variant="secondary" onClick={() => setConfirming(null)}>Cancel</Button>
        <Button type="button" onClick={() => void run(async () => {
          if (linking) await call("billing.link-pop", { popId: confirming!.id, invoiceId });
          else await call("billing.confirm-pop", { popId: confirming!.id, invoiceId: invoiceId || null, amountMinor: toMinor(amount), paidAt });
          setConfirming(null);
        }, linking ? "Proof linked to its payment" : "Payment confirmed")}>{linking ? "Link to this payment" : "Confirm"}</Button>
      </>}>
        <Field label="Invoice">
          <Select value={invoiceId} onChange={(e) => chooseInvoice(e.target.value)}>
            <option value="">Choose the invoice…</option>
            {openInvoices.length > 0 ? (
              <optgroup label="Waiting for money">
                {openInvoices.map((i) => <option key={i.id} value={i.id}>{i.number} · {i.customerName ?? i.customerRef} · {money(i.outstandingMinor ?? 0, i.currency)} owed</option>)}
              </optgroup>
            ) : null}
            {paidInvoices.length > 0 ? (
              <optgroup label="Already paid (records no new money)">
                {paidInvoices.map((i) => <option key={i.id} value={i.id}>{i.number} · {i.customerName ?? i.customerRef} · paid</option>)}
              </optgroup>
            ) : null}
          </Select>
        </Field>
        {openInvoices.length === 0 && !linking ? (
          <Muted>{paidInvoices.length > 0 ? "No invoice is waiting for money. If this payment is already recorded, pick its paid invoice to link the proof. If not, send the invoice first." : "No invoice is waiting for money. Send the invoice first, then confirm this proof."}</Muted>
        ) : null}
        {linking ? null : <Field label={`Amount in the bank (${currencyOf(invoiceId || null)})`}><Input value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>}
        {linking ? null : <Field label="Date it cleared"><Input type="date" value={paidAt} max={today()} onChange={(e) => setPaidAt(e.target.value)} /></Field>}
      </Modal>
    </div>
  );
}

/** Client workspace: unused credit, statement, reminder opt-out. */
function ClientMoney() {
  const { snapshot, call, run, say, scope, clientName } = useBilling();
  const [from, setFrom] = useState(new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10));
  const [to, setTo] = useState(today());
  const credit = snapshot.customerCredit ?? [];
  if (!scope) return null;
  const client = `${scope.kind}:${scope.id}`;
  return (
    <>
      <Card title="Customer credit">
        {credit.length === 0 ? <Muted>{clientName} has no unused credit.</Muted> : credit.map((c) => (
          <Row key={`${c.sourceKind}:${c.sourceId}`} style={{ justifyContent: "space-between", fontSize: 13 }}>
            <span>{words(c.sourceKind === "payment" ? "overpayment" : "credit note")} · {c.label} · {fmtDate(c.at)}</span>
            <span>{money(c.availableMinor, c.currency)} left</span>
          </Row>
        ))}
        {credit.length > 0 ? <Muted>Use it from an unpaid invoice: open the invoice → Use customer credit.</Muted> : null}
      </Card>
      <Card title="Statement">
        <Row style={{ alignItems: "end" }}>
          <Field label="From"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <SmallButton style={{ height: 36 }} onClick={() => void call<{ base64: string; filename: string }>("billing.statement-pdf", { client, from, to }).then((r) => openBase64Pdf(r.base64, r.filename)).catch((e: unknown) => say(errorText(e)))}>Preview</SmallButton>
          {snapshot.features?.email ? <SmallButton style={{ height: 36 }} variant="primary" onClick={() => void run(() => call("billing.send-statement", { client, from, to }), "Statement queued in the Mailbox")}>Email statement</SmallButton> : null}
        </Row>
      </Card>
      <Card title="Payment reminders">
        <Row style={{ justifyContent: "space-between" }}>
          <Muted>{snapshot.dunningOptOut ? `${clientName} gets no payment reminders.` : snapshot.features?.dunning ? `${clientName} gets the reminder stages set in Billing settings.` : "Reminders are off in Billing settings."}</Muted>
          <SmallButton onClick={() => void run(() => call("billing.set-dunning-optout", { client, optOut: !snapshot.dunningOptOut }), snapshot.dunningOptOut ? "Reminders on for this client" : "No more reminders for this client")}>{snapshot.dunningOptOut ? "Send reminders again" : "Stop reminders"}</SmallButton>
        </Row>
      </Card>
    </>
  );
}

export function PaymentsEmpty() {
  return <EmptyState title="No payments yet" description="Payments appear when a person confirms a proof of payment, records one, or Accounting matches a bank line." />;
}
