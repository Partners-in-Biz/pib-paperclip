/**
 * Member Economics, pure part (PAR-16299, PAR-16278 Stage 7). No I/O.
 *
 * Revenue is what Billing's `invoice.paid` reported (`client_revenue`). It is credited to the
 * client's Account Owner. A client with no owner, a contact client, or an owner who is no longer
 * an active member goes to Unassigned / House. The Deal Closer is shown beside it ("Originated
 * by") and is never added to a total.
 *
 * Only ZAR is summed. Any other currency is listed, never converted or added.
 * Invariant: sum of member ZAR + House ZAR == total ZAR, in whole minor units.
 */

export const HOUSE = "house";
export const BASE_CURRENCY = "ZAR";
const DAY_MS = 86_400_000;

export type WindowKey = "30d" | "month" | "90d";

export interface RevenueWindow {
  key: WindowKey;
  label: string;
  /** ISO, inclusive. */
  from: string;
  /** ISO, exclusive. */
  to: string;
  priorFrom: string;
  priorTo: string;
}

/** Paid invoices of one client in one currency over a time range (already summed by the reader). */
export interface PaidAggregate {
  clientRef: string | null;
  currency: string;
  totalMinor: number;
  invoices: number;
}

export interface ClientInfo {
  clientRef: string;
  name: string;
  ownerUserId: string | null;
}

export interface MemberInfo {
  userId: string;
  role: string | null;
}

export interface CurrencyTotal {
  currency: string;
  totalMinor: number;
  invoices: number;
}

export interface ClientLine {
  clientRef: string;
  name: string;
  zarMinor: number;
  otherCurrencies: CurrencyTotal[];
  closerUserId: string | null;
}

export interface Bucket {
  /** Member user id, or `house`. */
  key: string;
  zarMinor: number;
  priorZarMinor: number;
  otherCurrencies: CurrencyTotal[];
  clients: ClientLine[];
  /** Non-adding: revenue of the clients this person closed (first win). Not part of any total. */
  originated: { clients: number; zarMinor: number };
}

export interface WindowResult {
  window: RevenueWindow;
  members: Bucket[];
  house: Bucket;
  totalZarMinor: number;
  priorTotalZarMinor: number;
  /** Every non-ZAR currency paid in the window, listed and never summed into the ZAR totals. */
  otherCurrencies: CurrencyTotal[];
}

export interface MemberEconomicsInput {
  now: Date;
  members: MemberInfo[];
  clients: ClientInfo[];
  /** clientRef -> closer user id (first win). */
  closers: Record<string, string>;
  /** Per window key: what was paid in the window and in the prior one. */
  payments: Record<WindowKey, { current: PaidAggregate[]; prior: PaidAggregate[] }>;
}

/** The three windows and the prior one of each, ending at `now` (UTC; the month is the calendar month so far). */
export function revenueWindows(now: Date): RevenueWindow[] {
  const end = now.getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const rolling = (key: WindowKey, label: string, days: number): RevenueWindow => ({
    key,
    label,
    from: iso(end - days * DAY_MS),
    to: iso(end),
    priorFrom: iso(end - 2 * days * DAY_MS),
    priorTo: iso(end - days * DAY_MS),
  });
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const priorMonthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
  return [
    rolling("30d", "Last 30 days", 30),
    {
      key: "month",
      label: "This month (vs last month)",
      from: iso(monthStart),
      to: iso(end),
      priorFrom: iso(priorMonthStart),
      priorTo: iso(monthStart),
    },
    rolling("90d", "Last 90 days", 90),
  ];
}

/** Where a client's revenue goes: its owner when that person is an active member, else House. */
export function accountOwnerOf(client: ClientInfo | undefined, activeUserIds: ReadonlySet<string>): string {
  if (!client || client.clientRef.startsWith("contact:")) return HOUSE;
  const owner = client.ownerUserId;
  return owner && activeUserIds.has(owner) ? owner : HOUSE;
}

function addCurrency(map: Map<string, CurrencyTotal>, currency: string, totalMinor: number, invoices: number): void {
  const entry = map.get(currency) ?? { currency, totalMinor: 0, invoices: 0 };
  entry.totalMinor += totalMinor;
  entry.invoices += invoices;
  map.set(currency, entry);
}

const sortedCurrencies = (map: Map<string, CurrencyTotal>): CurrencyTotal[] => [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency));

export function buildMemberEconomics(input: MemberEconomicsInput): { windows: WindowResult[] } {
  const active = new Set(input.members.map((m) => m.userId));
  const clientByRef = new Map(input.clients.map((c) => [c.clientRef, c]));
  const windows = revenueWindows(input.now).map((window): WindowResult => {
    const bucketKeys = [...input.members.map((m) => m.userId), HOUSE];
    const acc = new Map(
      bucketKeys.map((key) => [
        key,
        { zar: 0, prior: 0, other: new Map<string, CurrencyTotal>(), clients: new Map<string, ClientLine>(), originatedClients: new Set<string>(), originatedZar: 0 },
      ]),
    );
    const allOther = new Map<string, CurrencyTotal>();
    let total = 0;
    let priorTotal = 0;

    const bucketOf = (clientRef: string | null) => acc.get(clientRef ? accountOwnerOf(clientByRef.get(clientRef), active) : HOUSE)!;

    for (const row of input.payments[window.key].current) {
      const bucket = bucketOf(row.clientRef);
      const currency = row.currency.toUpperCase();
      const ref = row.clientRef ?? "";
      const info = row.clientRef ? clientByRef.get(row.clientRef) : undefined;
      const line = bucket.clients.get(ref) ?? { clientRef: ref, name: info?.name ?? (ref || "No client"), zarMinor: 0, otherCurrencies: [], closerUserId: input.closers[ref] ?? null };
      bucket.clients.set(ref, line);
      if (currency === BASE_CURRENCY) {
        bucket.zar += row.totalMinor;
        total += row.totalMinor;
        line.zarMinor += row.totalMinor;
      } else {
        addCurrency(bucket.other, currency, row.totalMinor, row.invoices);
        addCurrency(allOther, currency, row.totalMinor, row.invoices);
        const existing = line.otherCurrencies.find((c) => c.currency === currency);
        if (existing) {
          existing.totalMinor += row.totalMinor;
          existing.invoices += row.invoices;
        } else line.otherCurrencies.push({ currency, totalMinor: row.totalMinor, invoices: row.invoices });
      }
      // Originated by: the closer's own bucket, beside the owner's. Never added to a total.
      const closer = row.clientRef ? input.closers[row.clientRef] : undefined;
      if (closer && acc.has(closer) && closer !== HOUSE) {
        const mine = acc.get(closer)!;
        mine.originatedClients.add(ref);
        if (currency === BASE_CURRENCY) mine.originatedZar += row.totalMinor;
      }
    }
    for (const row of input.payments[window.key].prior) {
      if (row.currency.toUpperCase() !== BASE_CURRENCY) continue;
      bucketOf(row.clientRef).prior += row.totalMinor;
      priorTotal += row.totalMinor;
    }

    const toBucket = (key: string): Bucket => {
      const a = acc.get(key)!;
      return {
        key,
        zarMinor: a.zar,
        priorZarMinor: a.prior,
        otherCurrencies: sortedCurrencies(a.other),
        clients: [...a.clients.values()].sort((x, y) => y.zarMinor - x.zarMinor || x.name.localeCompare(y.name)),
        originated: { clients: a.originatedClients.size, zarMinor: a.originatedZar },
      };
    };
    return {
      window,
      members: input.members.map((m) => toBucket(m.userId)),
      house: toBucket(HOUSE),
      totalZarMinor: total,
      priorTotalZarMinor: priorTotal,
      otherCurrencies: sortedCurrencies(allOther),
    };
  });
  return { windows };
}
