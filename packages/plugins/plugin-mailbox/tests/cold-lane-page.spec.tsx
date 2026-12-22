// @vitest-environment jsdom
/** The Mailbox page with one lane mailbox (PAR-22269): the panel is there, and the page offers nothing the worker would refuse. */
import * as React from "react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LANE = "hello@send.example";
const OWN = "peet@own.example";
const account = (id: string, address: string, over: Record<string, unknown> = {}) => ({ id, address, provider: "gmail", status: "connected", is_default: false, has_credential: true, last_sync_at: null, last_error: null, sync_stats: null, can_manage: true, ...over });
const now = new Date().toISOString();
const snapshot = {
  viewer: { userId: "u", isAdmin: true, scoped: false },
  settings: { href: "#", saved: true, googleClientId: true, googleClientSecret: true, encryptionKey: true },
  // The lane mailbox comes first, so a "first mailbox that can send" default would take it.
  accounts: [account("lane", LANE, { cold_lane: true }), account("own", OWN), account("two", "two@own.example")],
  delegations: [{ id: "g1", account_id: "two", agent_id: "agent-1", can_send: false }],
  messages: [{ id: "d1", account_id: "lane", subject: "Lane draft", direction: "outbound", body: "Hi", status: "draft", send_error: null, to_addrs: [{ email: "ada@acme.example" }], created_at: now, updated_at: now }],
  unreadCount: 0, sendCounts: {}, categoryCounts: {}, categories: [],
};
const mail = (id: string, account_id: string, subject: string) => ({ id, account_id, subject, snippet: "", from: { email: "ada@acme.example" }, to_addrs: [], attachments: [], labels: [], received_at: now, created_at: now, is_read: true, category: null });
const inbox = { messages: [mail("m1", "lane", "Lane mail"), mail("m2", "own", "Own mail")], clients: [] };

vi.mock("../src/ui/actions.js", () => {
  const cache: Record<string, (params: unknown) => Promise<unknown>> = {};
  const use = (key: string) => (cache[key] ||= async () => {
    if (key === "mailbox.load") return snapshot;
    if (key === "mailbox.inbox") return inbox;
    if (key === "mailbox.cold-lane") return { mailboxes: [] };
    if (key === "mailbox.thread-context") return { messages: [], tasks: [] };
    return {};
  });
  return { useMailboxAction: use, useAccessMe: () => cache.me || (cache.me = async () => ({ mode: "open", open: true, permissions: [] })) };
});

const location = { pathname: "/PAR/mailbox", search: "", hash: "" };
const nav = { navigate: () => undefined, linkProps: (to: string) => ({ href: to }), resolveHref: (to: string) => to };
(globalThis as Record<string, unknown>).__paperclipPluginBridge__ = {
  react: React,
  sdkUi: {
    usePluginAction: () => async () => ({}),
    usePluginData: () => ({ data: null, loading: false, error: null, refresh: () => undefined }),
    usePluginToast: () => () => undefined,
    useHostContext: () => ({ companyId: "co", companyPrefix: "PAR", userId: "u" }),
    useHostLocation: () => location,
    useHostNavigation: () => nav,
    useHostNewIssue: () => ({ openNewIssue: () => undefined }),
    DataTable: ({ columns, rows }: { columns: Array<{ key: string; render?: (value: unknown, row: unknown) => React.ReactNode }>; rows: Array<Record<string, unknown>> }) =>
      createElement("table", null, createElement("tbody", null, rows.map((row, i) => createElement("tr", { key: i }, columns.map((c) => createElement("td", { key: c.key }, c.render ? c.render(row[c.key], row) : String(row[c.key] ?? ""))))))),
  },
};
vi.stubGlobal("fetch", async () => new Response("[]", { status: 404 }));

const { MailboxPage } = await import("../src/ui/index.js");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
async function open(search: string) {
  location.search = search;
  window.history.replaceState(null, "", `/PAR/mailbox${search}`);
  await act(async () => root.render(createElement(MailboxPage as React.FC<{ context: unknown }>, { context: { companyId: "co", companyPrefix: "PAR", userId: "u" } })));
  await settle();
}
const buttons = () => [...document.querySelectorAll("button")];
const button = (label: string) => buttons().find((b) => b.textContent?.trim() === label);
const click = async (el: HTMLElement | undefined) => {
  if (!el) throw new Error(`nothing to click: ${buttons().map((b) => b.textContent || b.getAttribute("aria-label")).join(" | ")}`);
  await act(async () => el.click());
  await settle();
};
const options = () => [...document.querySelectorAll("select option")].map((o) => o.textContent);

describe("the Mailbox page with a cold lane mailbox", () => {
  it("shows the lane panel on the Mailboxes tab", async () => {
    await open("?tab=mailboxes");
    expect(document.body.textContent).toContain("Cold sending lane");
  });

  it("does not offer it in New draft", async () => {
    await open("?tab=drafts");
    await click(button("+ New draft"));
    expect(options()).toContain(OWN);
    expect(options()).not.toContain(LANE);
  });

  it("a compose link picks a mailbox outside the lane", async () => {
    await open("?compose=1&to=ada@acme.example");
    const from = [...document.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.textContent === OWN))!;
    expect(from.value).toBe("own");
  });

  it("does not offer it in the agent access pickers", async () => {
    for (const label of ["Give an agent access", "Copy access"]) {
      await open("?tab=mailboxes");
      await click(buttons().find((b) => b.textContent?.includes(label)));
      expect(options().join(" | "), label).toContain(OWN);
      expect(options().join(" | "), label).not.toContain(LANE);
    }
  });

  it("its card menu has no module mail, client or copy access item", async () => {
    await open("?tab=mailboxes");
    // A card is the closest block around the address that has its Sync button.
    const card = (address: string) => {
      let el = [...document.querySelectorAll<HTMLElement>("strong")].find((s) => s.textContent === address)!.parentElement!;
      while (![...el.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sync")) el = el.parentElement!;
      return el.textContent ?? "";
    };
    const items = ["Send all module mail from here", "Give it to a client…", "Copy agent access from another mailbox…"];
    expect(card(LANE)).toContain("Sharing & auto-tasks…");
    for (const item of items) expect(card(LANE)).not.toContain(item);
    for (const item of items) expect(card(OWN)).toContain(item);
  });

  it("lane mail has no Reply, Reply all or Forward; other mail does", async () => {
    await open("?tab=inbox");
    const openMail = (subject: string) => click(buttons().find((b) => b.textContent?.includes(subject)) ?? ([...document.querySelectorAll<HTMLElement>("*")].filter((el) => el.textContent?.trim() === subject).pop()));
    await openMail("Lane mail");
    expect(document.body.textContent).toContain("Cold lane mail: it cannot be answered or forwarded here.");
    for (const label of ["Reply", "Reply all", "Forward"]) expect(button(label), label).toBeUndefined();
    await click(button("Close"));
    await openMail("Own mail");
    for (const label of ["Reply", "Reply all", "Forward"]) expect(button(label), label).toBeDefined();
  });

  it("a lane draft cannot be sent from the editor", async () => {
    await open("?tab=drafts");
    await click(buttons().find((b) => b.textContent?.includes("Lane draft")) ?? ([...document.querySelectorAll<HTMLElement>("*")].filter((el) => el.textContent?.trim() === "Lane draft").pop()));
    expect(document.body.textContent).toContain(`${LANE} is kept for the cold sending lane`);
    const send = buttons().filter((b) => /^Send\b/.test(b.textContent?.trim() ?? ""));
    expect(send.length).toBeGreaterThan(0);
    expect(send.every((b) => b.disabled)).toBe(true);
  });
});
