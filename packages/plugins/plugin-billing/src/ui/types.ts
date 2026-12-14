import type { ClientKind } from "@partnersinbiz/pib-plugin-kit/client-ref";

export interface Address {
  email: string;
  name?: string | null;
}

export interface Invoice {
  id: string;
  number: string | null;
  status: string;
  currency: string;
  customerKind?: string;
  customerRef: string;
  customerName?: string | null;
  taxRate?: number;
  defaultTaxCode?: string | null;
  pricesIncludeVat?: boolean;
  dueAt?: string | null;
  sentAt?: string | null;
  paidAt?: string | null;
  subtotalMinor?: number;
  vatMinor?: number;
  totalMinor: number;
  paidMinor?: number;
  creditedMinor?: number;
  writtenOffMinor?: number;
  outstandingMinor?: number;
  pendingPops?: number;
  pendingAction?: string | null;
  approvalIssueId?: string | null;
  deliveryStatus?: string | null;
  deliveryError?: string | null;
  ledgerStatus?: string | null;
  ledgerError?: string | null;
  journalNumber?: string | null;
  notes?: string | null;
  sendTo?: Address[];
  shared?: boolean;
  recurringId?: string | null;
  subscriptionId?: string | null;
  quoteId?: string | null;
  dealId?: string | null;
  createdAt?: string | null;
  /** Payments dated after today: in no total until that day (the page flags them). */
  futurePaidMinor?: number;
  futurePayments?: number;
  nextFuturePaidAt?: string | null;
}

/** A payment dated after today (Billing counts it from that day; a person checks the date). */
export interface FuturePayment {
  invoiceId: string;
  number: string;
  customerName: string;
  amountMinor: number;
  currency: string;
  paidAt: string | null;
  count: number;
}

export interface Quote {
  id: string;
  number: string;
  status: string;
  currency: string;
  customerKind?: string;
  customerRef: string;
  customerName?: string | null;
  subtotalMinor?: number;
  vatMinor?: number;
  totalMinor: number;
  validUntil?: string | null;
  convertedInvoiceId?: string | null;
  defaultTaxCode?: string | null;
  pricesIncludeVat?: boolean;
  notes?: string | null;
  pendingAction?: string | null;
  approvalIssueId?: string | null;
  deliveryStatus?: string | null;
  deliveryError?: string | null;
  sendTo?: Address[];
  dealId?: string | null;
  sentAt?: string | null;
  acceptedAt?: string | null;
  createdAt?: string | null;
}

export interface Line {
  id: string;
  description: string;
  quantity: number;
  unitAmountMinor: number;
  taxCode: string | null;
  netMinor: number;
  vatMinor: number;
  grossMinor: number;
  fromTime?: boolean;
  /** Percentage lines (profit share, commission). `percentRateBp` is the commission rate; VAT stays on the tax code. */
  lineKind?: "fixed" | "percentage";
  percentRateBp?: number | null;
  ratePercentLabel?: string | null;
  baseKind?: "gross_profit" | "attributed_revenue" | null;
  baseAmountMinor?: number | null;
  sourceLabel?: string | null;
  sourceUrl?: string | null;
  sourceRef?: string | null;
  hasSourceFile?: boolean;
  sourceFileName?: string | null;
  sourceFileMime?: string | null;
  sourceFileBytes?: number | null;
}

export interface TaxGroup {
  taxCode: string | null;
  rateBp: number;
  netMinor: number;
  vatMinor: number;
  grossMinor: number;
}

export interface Payment {
  id: string;
  amountMinor: number;
  allocatedMinor: number;
  creditMinor: number;
  method: string;
  reference: string | null;
  source: string;
  bankTxId: string | null;
  paidAt: string | null;
  ledgerStatus: string | null;
  journalNumber: string | null;
}

export interface CreditNote {
  id: string;
  number: string | null;
  invoiceId: string;
  invoiceNumber?: string | null;
  amountMinor: number;
  currency?: string | null;
  reason: string;
  status: string;
  createdAt?: string | null;
  deliveryStatus?: string | null;
  ledgerStatus?: string | null;
  journalNumber?: string | null;
}

export interface Pop {
  id: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  source: string;
  matchBasis: string | null;
  status: string;
  amountMinor: number | null;
  reference: string | null;
  fromEmail: string | null;
  fromName: string | null;
  subject: string | null;
  snippet: string | null;
  hasFile: boolean;
  fileName: string | null;
  attachments: Array<{ filename: string }>;
  issueId: string | null;
  paymentId: string | null;
  rejectReason: string | null;
  receivedAt: string | null;
}

export interface CreditSource {
  sourceKind: "credit_note" | "payment";
  sourceId: string;
  availableMinor: number;
  currency: string;
  at: string | null;
  label: string;
}

export interface Delivery {
  key: string;
  status: string;
  error: string | null;
  subject: string;
  sentAt: string | null;
  createdAt: string | null;
}

/** One online payment link (Stripe, PayFast, the test provider). The address is present only while it can be paid. */
export interface PaymentLink {
  id: string;
  invoiceId: string;
  provider: string;
  label: string;
  status: "active" | "paid" | "cancelled" | "needs_attention" | "failed";
  amountMinor: number;
  currency: string;
  url: string | null;
  paidAt: string | null;
  feeMinor: number | null;
  refundedMinor: number;
  lastError: string | null;
  createdAt: string | null;
}

export interface Refund {
  id: string;
  provider: string;
  amountMinor: number;
  reason: string | null;
  source: string;
  createdAt: string | null;
}

export interface ProviderInfo {
  key: string;
  label: string;
  enabled: boolean;
  blocker: string | null;
  webhookUrl: string | null;
  switchedOn?: boolean;
}

export interface PaymentEvent {
  key: string;
  provider: string;
  kind: string;
  result: "applied" | "ignored" | "needs_attention" | "failed";
  detail: string | null;
  at: string | null;
}

/** `billing.payments`: providers, links that need a person, and the last deliveries the providers made. */
export interface PaymentsStatus {
  providers: ProviderInfo[];
  attention: PaymentLink[];
  events: PaymentEvent[];
}

export interface InvoiceDetail {
  invoice: Invoice;
  readOnly: boolean;
  lines: Line[];
  groups: TaxGroup[];
  legacyVat: boolean;
  payments: Payment[];
  credits: Array<{ id: string; sourceKind: string; sourceId: string; amountMinor: number; createdAt: string | null }>;
  creditNotes: CreditNote[];
  pops: Pop[];
  deliveries: Delivery[];
  reminders: Array<{ stage: number; status: string; createdAt: string | null; error: string | null }>;
  recipients: Address[];
  customerCredit: CreditSource[];
  ledgerKey: string;
  paymentLinks?: PaymentLink[];
  refunds?: Refund[];
  /** Linked partner workspaces this invoice was delivered to as a bill. */
  partnerDeliveries?: PartnerDelivery[];
}

export interface PartnerDelivery {
  partnerName: string;
  deliveredAt: string | null;
  /** The invoice was voided after delivery; the partner's bill was withdrawn. */
  withdrawn: boolean;
}

/** A bill Billing drafted from a linked partner's sent invoice. */
export interface PartnerBillInfo {
  sourceCompanyId: string | null;
  invoiceId: string;
  /** What the sender's invoice says: unpaid, partially_paid, paid, written_off or voided. */
  paymentStatus: string;
}

export interface QuoteDetail {
  quote: Quote;
  lines: Line[];
  groups: TaxGroup[];
  legacyVat: boolean;
  deliveries: Delivery[];
  recipients: Address[];
}

export interface Expense {
  id: string;
  description: string;
  amountMinor: number;
  currency: string;
  category: string;
  incurredOn: string | null;
  vendor: string | null;
  taxCode: string | null;
  vatMinor: number;
  vatClaimable: boolean;
  paidFrom: string;
  status: string;
  hasReceipt: boolean;
  receiptName: string | null;
  extraction: { fields?: Record<string, unknown> | null; error?: string | null; jev?: Record<string, unknown> } | null;
  needsReview: boolean;
  ledgerStatus: string | null;
  journalNumber: string | null;
}

export interface BillLine {
  id: string;
  description: string;
  quantity: number;
  unitAmountMinor: number;
  taxCode: string | null;
  category: string | null;
  netMinor: number;
  vatMinor: number;
  grossMinor: number;
}

export interface Bill {
  id: string;
  supplierKind: string;
  supplierRef: string | null;
  supplierName: string;
  supplierEmail: string | null;
  supplierReference: string | null;
  status: string;
  currency: string;
  pricesIncludeVat: boolean;
  category: string;
  subtotalMinor: number;
  vatMinor: number;
  totalMinor: number;
  paidMinor: number;
  outstandingMinor: number;
  issueDate: string | null;
  dueDate: string | null;
  notes: string | null;
  source: string;
  partner?: PartnerBillInfo | null;
  hasFile: boolean;
  fileName: string | null;
  pendingAction: string | null;
  approvalIssueId?: string | null;
  ledgerStatus: string | null;
  ledgerError: string | null;
  journalNumber: string | null;
  lines: BillLine[];
  payments?: Array<{ id: string; amountMinor: number; paidAt: string | null; method: string; reference: string | null; bankTxId: string | null }>;
}

export interface TimeEntry {
  id: string;
  owner: string;
  description: string;
  customerKind: string | null;
  customerRef: string | null;
  customerName: string | null;
  startedAt: string | null;
  endedAt: string | null;
  running: boolean;
  minutes: number;
  rateMinor: number;
  currency: string;
  amountMinor: number;
  billable: boolean;
  invoiceId: string | null;
}

export interface Plan {
  id: string;
  name: string;
  description: string | null;
  priceMinor: number;
  currency: string;
  period: string;
  taxCode: string | null;
  active: boolean;
}

export interface Subscription {
  id: string;
  planId: string | null;
  customerKind: string;
  customerRef: string;
  customerName: string | null;
  description: string;
  priceMinor: number;
  currency: string;
  period: string;
  status: string;
  autoSend: boolean;
  nextInvoiceAt: string | null;
  cancelledAt: string | null;
}

export interface Recurring {
  id: string;
  templateInvoiceId: string;
  frequency: string;
  nextRunAt: string | null;
  isActive: boolean;
  autoSend: boolean;
  endsAt: string | null;
}

export interface Client {
  kind: ClientKind;
  id: string;
  name: string;
  email?: string | null;
}

export interface WorkspaceClient {
  kind: ClientKind;
  id: string;
  name: string | null;
  detail: string | null;
  found: boolean;
}

/** An open decision or reminder approval waiting on a person. */
export interface Decision {
  issueId: string;
  kind: "pop" | "bank_match" | "payment" | "credit_note" | "reminder" | string;
  title: string;
  invoiceId: string | null;
  amountMinor: number | null;
  currency: string | null;
  createdAt: string | null;
}

/** Billing's standing issues for the Account Manager (drafts to send, overdue invoices, quote replies, won deals). */
export interface WorkIssue {
  kind: "drafts" | "overdue" | "quote_reply" | "deal_won" | string;
  issueId: string;
  subjectId: string | null;
}

export interface TeamStatus {
  /** A running Account Manager agent takes Billing's follow-ups. */
  accountManager: boolean;
  /** Who the follow-ups go to now. */
  via: string;
  setupHref: string;
}

export interface Snapshot {
  /** Online payments: which providers are on and, for those that are not, why. EFT stays the default. */
  payments?: { providers: ProviderInfo[] };
  /** The day every money figure is for (`YYYY-MM-DD`): nothing dated later counts. */
  asOf?: string;
  /** True when this caller is scoped to the CRM companies they manage (`linked` access under `enforce`). */
  scopedToOwnClients?: boolean;
  futurePayments?: FuturePayment[];
  settingsSaved?: boolean;
  defaults?: { currency: string; taxRate: number; taxCode: string | null; senderName: string; pricesIncludeVat: boolean; reportingCurrency: string; hourlyRateMinor: number };
  features?: { email: boolean; r2: boolean; receipts: boolean; jev: boolean; ledger: boolean; dunning: boolean; numbering: string };
  taxCodes?: Array<{ code: string; label: string; rate: number }>;
  expenseCategories?: string[];
  client?: WorkspaceClient | null;
  clients?: Client[];
  invoices: Invoice[];
  quotes?: Quote[];
  expenses?: Expense[];
  bills?: Bill[];
  recurring?: Recurring[];
  creditNotes?: CreditNote[];
  pops?: Pop[];
  time?: TimeEntry[];
  retainers?: { plans: Plan[]; subscriptions: Subscription[] };
  customerCredit?: CreditSource[];
  dunningOptOut?: boolean;
  decisions?: Decision[];
  workIssues?: WorkIssue[];
  team?: TeamStatus | null;
}
