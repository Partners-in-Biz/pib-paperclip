// @vitest-environment jsdom
/**
 * The draft editor's Delete (PAR-17319): a draft an issue or a support case waits on needs a one-line reason. The page may not
 * know every link (one named only by `supportCaseId`), so when the server asks for a reason the reason panel opens.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ key: string; params: Record<string, unknown> }> = [];
let deleteAnswer: (params: Record<string, unknown>) => Promise<unknown> = async () => ({ deleted: true });

vi.mock("../src/ui/actions.js", () => ({
  useMailboxAction: (key: string) => async (params: Record<string, unknown>) => {
    calls.push({ key, params });
    if (key === "mailbox.delete-draft") return deleteAnswer(params);
    return {};
  },
}));
vi.mock("../src/ui/mail-context.js", () => ({ MailContext: () => null }));

const { DraftEditor } = await import("../src/ui/draft-editor.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DRAFT = { id: "d-1", account_id: "acc-1", subject: "Re: Our website is down", body: "We are on it.", status: "draft", send_error: null, to_addrs: [{ email: "ada@acme.co.za" }] };

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  calls.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const click = async (label: string) => {
  const b = button(label);
  if (!b) throw new Error(`no button ${label}: ${[...document.querySelectorAll("button")].map((x) => x.textContent).join(" | ")}`);
  await act(async () => b.click());
};
const typeReason = async (text: string) => {
  const area = document.querySelector("textarea")!;
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    set.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

function render(linked: boolean, onChanged = vi.fn(async () => undefined)) {
  act(() => root.render(createElement(DraftEditor, { draft: DRAFT, from: "peet@partnersinbiz.online", drafter: "You", agentDrafted: false, linked, canSend: true, onClose: () => undefined, onChanged })));
  return onChanged;
}

describe("deleting a linked draft from the editor (PAR-17319)", () => {
  it("a linked draft opens the reason panel, and Delete draft stays off until a reason is typed", async () => {
    const onChanged = render(true);
    await click("Delete…");
    expect(button("Delete draft")!.disabled).toBe(true);
    await typeReason("Answered by phone");
    expect(button("Delete draft")!.disabled).toBe(false);
    await click("Delete draft");
    expect(calls.filter((c) => c.key === "mailbox.delete-draft").map((c) => c.params)).toEqual([{ messageId: "d-1", reason: "Answered by phone" }]);
    expect(onChanged).toHaveBeenCalledWith("Draft deleted. The linked task was told why.", true);
  });

  it("a draft linked only by supportCaseId, which the page did not know: the server asks for a reason and the panel opens", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    deleteAnswer = async (params) => {
      if (!String(params.reason ?? "").trim()) throw new Error("Say why, in a few words: the agent that wrote it and the issue it was for are told");
      return { deleted: true };
    };
    const onChanged = render(false);
    await click("Delete");
    expect(onChanged).not.toHaveBeenCalled();
    expect(document.querySelector("textarea")).not.toBeNull();
    expect(document.body.textContent).toContain("A task or support case waits on this draft: say why you delete it.");
    expect(button("Delete draft")!.disabled).toBe(true);
    await typeReason("Client called instead");
    await click("Delete draft");
    expect(calls.filter((c) => c.key === "mailbox.delete-draft").map((c) => c.params.reason)).toEqual(["", "Client called instead"]);
    expect(onChanged).toHaveBeenCalledWith("Draft deleted. The linked task was told why.", true);
  });

  it("a draft linked to nothing is deleted after a plain confirm, with no reason", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    deleteAnswer = async () => ({ deleted: true });
    const onChanged = render(false);
    await click("Delete");
    expect(calls.filter((c) => c.key === "mailbox.delete-draft").map((c) => c.params)).toEqual([{ messageId: "d-1", reason: "" }]);
    expect(onChanged).toHaveBeenCalledWith("Draft deleted", true);
  });
});
