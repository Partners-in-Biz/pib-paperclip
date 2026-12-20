// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PaletteEditor } from "./PaletteEditor";

const hex = (digits: string) => `#${digits}`;

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.documentElement.classList.remove("dark");
});

const hexInput = (token: string) => container.querySelector<HTMLInputElement>(`input[aria-label="Board ${token} hex"]`)!;
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(name) || b.getAttribute("aria-label") === name)!;
function mount(props: Partial<React.ComponentProps<typeof PaletteEditor>> = {}) {
  const onSave = vi.fn(async () => undefined);
  const onReset = vi.fn(async () => undefined);
  act(() => root.render(<PaletteEditor label="Board" theme={null} onSave={onSave} onReset={onReset} {...props} />));
  return { onSave, onReset };
}

it("shows seven token rows with a hex input, a swatch and a reset each", () => {
  mount();
  expect(container.querySelectorAll("li")).toHaveLength(7);
  expect(container.querySelectorAll('input[type="color"]')).toHaveLength(7);
  expect(hexInput("yellow")).toBeTruthy();
  expect(container.querySelector('button[aria-label="Reset blue"]')).toBeTruthy();
});

it("refuses a bad hex inline and blocks Save; a good one saves lower-cased with the other tokens left out", async () => {
  const { onSave } = mount();
  type(hexInput("blue"), "red;}x{");
  expect(container.textContent).toContain("six hex digits");
  expect(button("Save palette").disabled).toBe(true);
  type(hexInput("blue"), hex("3B82F6"));
  expect(button("Save palette").disabled).toBe(false);
  await act(async () => button("Save palette").click());
  expect(onSave).toHaveBeenCalledWith({ colors: { blue: hex("3b82f6") } });
});

it("keeps the stored fonts when saving colours", async () => {
  const { onSave } = mount({ theme: { colors: { rose: hex("e11d48") }, fonts: { heading: "poppins" } } });
  type(hexInput("blue"), hex("112233"));
  await act(async () => button("Save palette").click());
  expect(onSave).toHaveBeenCalledWith({ fonts: { heading: "poppins" }, colors: { blue: hex("112233"), rose: hex("e11d48") } });
});

it("warns below 3:1 contrast for the active scheme", () => {
  mount();
  type(hexInput("slate"), hex("111111"));
  expect(container.querySelector('[role="status"]')?.textContent).toContain("below 3:1");
  type(hexInput("slate"), hex("fafafa"));
  expect(container.querySelector('[role="status"]')).toBeNull();
  document.documentElement.classList.add("dark");
  type(hexInput("slate"), hex("fafafa"));
  type(hexInput("slate"), hex("fafafb"));
  expect(container.querySelector('[role="status"]')?.textContent).toContain("below 3:1");
});

it("per-token reset empties one field; Reset to default theme calls onReset", async () => {
  const { onReset } = mount({ theme: { colors: { blue: hex("112233") } } });
  expect(hexInput("blue").value).toBe(hex("112233"));
  act(() => (container.querySelector('button[aria-label="Reset blue"]') as HTMLButtonElement).click());
  expect(hexInput("blue").value).toBe("");
  await act(async () => button("Reset to default theme").click());
  expect(onReset).toHaveBeenCalledOnce();
});

it("shows the server's refusal", async () => {
  mount({ onSave: vi.fn(async () => { throw new Error("Planning canvas edit access required"); }) });
  type(hexInput("blue"), hex("112233"));
  await act(async () => button("Save palette").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("edit access required");
});

it("saves the chosen heading and body fonts, and nothing for Default", async () => {
  const { onSave } = mount({ theme: { fonts: { body: "caveat" } } });
  const select = (name: string) => container.querySelector<HTMLSelectElement>(`select[aria-label="Board ${name} font"]`)!;
  expect(select("body").value).toBe("caveat");
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  act(() => {
    setter.call(select("heading"), "merriweather");
    select("heading").dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Save palette").click());
  expect(onSave).toHaveBeenCalledWith({ colors: {}, fonts: { body: "caveat", heading: "merriweather" } });
  act(() => {
    setter.call(select("body"), "");
    select("body").dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Save palette").click());
  expect(onSave).toHaveBeenLastCalledWith({ colors: {}, fonts: { heading: "merriweather" } });
});
