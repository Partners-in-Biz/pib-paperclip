// @vitest-environment jsdom
/** Connecting, editing and disconnecting a lane mailbox on the page (PAR-22544): who sees it, and what happens to the password. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ key: string; params: Record<string, unknown> }> = [];
let refuse: Record<string, string> = {};
const box = (address: string, status = "paused") => ({ id: address, address, status, pauseReason: null, ceiling: 25, rampCap: 5, sendingDay: 1, capToday: 5, reservedToday: 0 });
const link = (address: string, over: Record<string, unknown> = {}) => ({ accountId: `acc-${address}`, address, connected: true, smtpHost: "smtp.cold.co", imapHost: "imap.cold.co", username: address, loginStopReason: null, ...over });
let connections: unknown[] = [];

vi.mock("../src/ui/actions.js", () => ({
  useMailboxAction: (key: string) => async (params: Record<string, unknown>) => {
    calls.push({ key, params });
    if (refuse[key]) throw new Error(refuse[key]);
    if (key === "mailbox.cold-lane") return { mailboxes: [box("a@cold.co"), box("b@cold.co")] };
    return key === "mailbox.lane-connections" ? { connections } : {};
  },
}));
const { ColdLanePanel } = await import("../src/ui/cold-lane-panel.js");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  calls.length = 0;
  refuse = {};
  connections = [link("a@cold.co"), link("b@cold.co", { connected: false }), link("old@cold.co")];
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const render = (isAdmin = true) => act(async () => root.render(createElement(ColdLanePanel, { companyId: "co-1", isAdmin })));
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === name || b.textContent === name) as HTMLButtonElement;
const click = (name: string) => act(async () => button(name).click());
const field = (name: string) => document.querySelector(`input[name="lane-${name}"]`) as HTMLInputElement;
const type = (name: string, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(name), value);
  field(name).dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = () => act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const sent = (key: string) => calls.filter((call) => call.key === key).map((call) => call.params);

describe("lane connection on the page", () => {
  it("a member who is no admin sees the lane, without any connection or button for it", async () => {
    await render(false);
    expect(sent("mailbox.lane-connections")).toEqual([]);
    expect(document.body.textContent).toContain("a@cold.co");
    expect(document.body.textContent).not.toContain("smtp.cold.co");
    for (const name of ["Connect mailbox", "Edit connection of a@cold.co", "Disconnect a@cold.co"]) expect(button(name)).toBeUndefined();
  });

  it("connects a mailbox: the password goes under `credentials`, the username defaults to the address", async () => {
    await render();
    await click("Connect mailbox");
    for (const [name, value] of [["address", "new@cold.co"], ["smtp", "smtp.x.co"], ["imap", "imap.x.co"], ["password", "s3cret"]] as const) await type(name, value);
    expect(field("password").type).toBe("password");
    await submit();
    expect(sent("mailbox.lane-connect")).toEqual([{ address: "new@cold.co", smtpHost: "smtp.x.co", imapHost: "imap.x.co", username: "new@cold.co", credentials: { password: "s3cret" } }]);
    expect(document.querySelector("form")).toBeNull();
  });

  it("edits with an empty password field, and after a refusal keeps the server and forgets the password", async () => {
    refuse = { "mailbox.lane-edit": "The mail server refused the username or password (SMTP)." };
    await render();
    await click("Edit connection of a@cold.co");
    expect([field("address").disabled, field("smtp").value, field("password").value, field("password").required]).toEqual([true, "smtp.cold.co", "", true]);
    await type("smtp", "smtp2.cold.co");
    await type("password", "wrong");
    await submit();
    expect(sent("mailbox.lane-edit")).toMatchObject([{ accountId: "acc-a@cold.co", smtpHost: "smtp2.cold.co", credentials: { password: "wrong" } }]);
    expect(document.querySelector('form [role="alert"]')?.textContent).toContain("refused the username or password");
    expect([field("smtp").value, field("password").value]).toEqual(["smtp2.cold.co", ""]);
  });

  it("disconnects and deletes only after a yes, and also shows a connection whose address left the lane", async () => {
    await render();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click("Disconnect a@cold.co");
    expect(sent("mailbox.disconnect")).toEqual([]);
    confirm.mockReturnValue(true);
    await click("Disconnect old@cold.co");
    await click("Delete b@cold.co");
    expect(sent("mailbox.disconnect")).toEqual([{ accountId: "acc-old@cold.co" }]);
    expect(sent("mailbox.delete-account")).toEqual([{ accountId: "acc-b@cold.co" }]);
  });

  it("offers Resume only while the sign-in works, and says how to repair a stopped one", async () => {
    await render();
    expect([Boolean(button("Resume a@cold.co")), button("Resume b@cold.co")]).toEqual([true, undefined]);
    act(() => root.unmount());
    root = createRoot(container);
    connections = [link("a@cold.co", { loginStopReason: "The server refused the password" })];
    await render();
    expect(button("Resume a@cold.co")).toBeUndefined();
    expect(document.body.textContent).toContain("Sign-in stopped: The server refused the password. Edit the connection");
  });

  it("says so when the connections cannot be loaded, and still shows the lane", async () => {
    refuse = { "mailbox.lane-connections": "Cannot verify your role in this company" };
    await render();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Cannot verify your role");
    expect(document.body.textContent).toContain("a@cold.co");
  });
});
