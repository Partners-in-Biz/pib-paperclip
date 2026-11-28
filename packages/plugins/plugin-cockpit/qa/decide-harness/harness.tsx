/** Offline render harness for the Decide tab (PAR-15348): mounts the real DecidePanel with a stubbed host bridge. `?first=approval|ask` picks the first card, `?empty=1` the empty state. */
import { createElement } from "react";
const q = new URLSearchParams(location.search);
const long = "Approve the very long named payout run for customer " + "Wolfeschlegelsteinhausenbergerdorff ".repeat(4);
const approval = (i: number, stress: boolean) => ({ ref: { kind: "approval", id: "a" + i, issueId: null }, title: stress ? long : "Approve payout " + i, why: "Because this blocks the release " + "and keeps waiting ".repeat(stress ? 14 : 2), options: ["Approve", "Reject"], recommended: null, details: [{ label: "Amount", value: "R 12 345 678.90" }, { label: "Payee", value: "A".repeat(80) }, { label: "Reference", value: "INV-" + "9".repeat(60) }], mode: "decide", href: "/issues/PAR-" + i, since: null, overdue: stress, class: "money" });
const ask = (i: number, stress: boolean) => ({ ref: { kind: "ask", id: "k" + i, issueId: "iss" + i }, title: stress ? long : "Question " + i + "?", why: "Because this blocks the release " + "and keeps waiting ".repeat(stress ? 14 : 2), options: stress ? ["Ship it to production now " + "x".repeat(60), "Wait a week", "Cancel"] : ["Yes", "No"], recommended: stress ? "Wait a week" : "Yes", details: [], mode: "decide", href: "/issues/PAR-" + i, since: null, overdue: false, class: "decision" });
const rest = Array.from({ length: 10 }, (_, i) => (i % 2 ? approval(i + 3, false) : ask(i + 3, false)));
const items = q.get("first") === "ask" ? [ask(1, true), approval(2, true), ...rest] : [approval(1, true), ask(2, true), ...rest];
const cache = new Map<string, unknown>();
const fix: Record<string, unknown> = {
  "access.me": { mode: "owner", open: true, permissions: ["*"] },
  "decide.queue": { items: q.get("empty") ? [] : items, notOwner: false, partial: ["cards (3 tasks unread)"], cardsAsOf: "2026-11-28T12:02:00.000Z", cardsRefreshing: false },
  "decide.ask": { result: "ok" }, "decide.approval": { result: "ok" }, "decide.card": { result: "ok" },
};
const g = globalThis as unknown as Record<string, unknown>;
g.__paperclipPluginBridge__ = { react: { createElement }, sdkUi: {
  usePluginAction: (k: string) => { if (!cache.has(k)) cache.set(k, async () => fix[k] ?? {}); return cache.get(k); },
  usePluginToast: () => () => undefined,
  useHostLocation: () => ({ pathname: "/PAR/cockpit", search: "?tab=decide", hash: "" }),
  useHostNavigation: () => ({ navigate: () => undefined, linkProps: (href: string) => ({ href }) }),
  useHostContext: () => ({ companyId: "c1" }),
} };
globalThis.fetch = (async (u: unknown) => /attachments/.test(String(u))
  ? new Response(JSON.stringify([{ contentType: "image/svg+xml", contentPath: "/shot.svg", createdAt: "2026-11-27T00:00:00Z", originalFilename: "shot.svg" }]), { status: 200 })
  : new Response("[]", { status: 404 })) as typeof fetch;
const { DecidePanel } = await import("@decide");
const { createRoot } = await import("react-dom/client");
createRoot(document.getElementById("root")!).render(createElement("div", { style: { maxWidth: 1200, margin: "0 auto", padding: 16 } }, createElement(DecidePanel, { linkFor: (h: string) => ({ href: h }), navigate: () => undefined })));
