// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CursorChatInput } from "@/components/planning-canvas/realtime/CursorChatInput";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Board({ onSearch, withChat }: { onSearch: () => void; withChat: boolean }) {
  useKeyboardShortcuts({ onSearch });
  const c = { canvasRef: { current: null }, realtime: { setSay: () => undefined } } as never;
  return withChat ? <CursorChatInput c={c} /> : <div />;
}

describe("cursor chat claims /", () => {
  let container: HTMLDivElement;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });
  afterEach(() => container.remove());

  const press = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));

  it("on a board, / opens the say box and not quick search", async () => {
    const onSearch = vi.fn();
    const root = createRoot(container);
    await act(async () => root.render(<Board onSearch={onSearch} withChat />));
    await act(async () => void press());
    expect(onSearch).not.toHaveBeenCalled();
    expect(document.querySelector("[data-testid=planning-canvas-say-input]")).not.toBeNull();
    await act(async () => root.unmount());
  });

  it("off the board, / still opens quick search", async () => {
    const onSearch = vi.fn();
    const root = createRoot(container);
    await act(async () => root.render(<Board onSearch={onSearch} withChat={false} />));
    await act(async () => void press());
    expect(onSearch).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });
});
