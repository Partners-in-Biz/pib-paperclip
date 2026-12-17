// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLANNING_CANVAS_LIMITS } from "@paperclipai/shared";

vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div data-testid="md">{children}</div> }));

import { DocView } from "./DocView";

let root: Root; let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const q = (id: string) => document.querySelector(`[data-testid="${id}"]`);
function show(props: Partial<Parameters<typeof DocView>[0]> = {}) {
  const onChange = vi.fn(); const onClose = vi.fn();
  act(() => root.render(<DocView title="Plan" markdown="# Hi" editable onChange={onChange} onClose={onClose} {...props} />));
  return { onChange, onClose };
}

describe("DocView", () => {
  it("lets an editor edit the source", () => {
    const { onChange } = show();
    const ta = q("canvas-doc-source") as HTMLTextAreaElement;
    expect(ta).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "# Changed");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("# Changed");
  });

  it("gives everyone else a read-only page", () => {
    show({ editable: false });
    expect(q("canvas-doc-source")).toBeNull();
    expect(q("canvas-doc-read")?.textContent).toContain("# Hi");
  });

  it("shows the limit count, and a message at the limit", () => {
    show();
    expect(q("canvas-doc-count")?.textContent).toBe("4 / 50,000");
    expect(q("canvas-doc-limit")).toBeNull();
    show({ markdown: "x".repeat(PLANNING_CANVAS_LIMITS.markdownMaxLength) });
    expect(q("canvas-doc-limit")?.textContent).toContain("50,000-character limit");
    expect(q("canvas-doc-count")?.textContent).toBe("50,000 / 50,000");
  });

  it("closes on Esc and on the close button", () => {
    const { onClose } = show();
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => { (document.querySelector('[aria-label="Close document"]') as HTMLElement).click(); });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
