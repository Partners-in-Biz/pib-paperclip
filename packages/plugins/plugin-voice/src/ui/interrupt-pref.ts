/**
 * "Interrupt by talking" (barge-in by voice). A saved choice wins. With none, it starts off on a touch device
 * (`pointer: coarse`), where the phone speaker's echo can trip it, and on elsewhere (PAR-15051 M1).
 */
export const INTERRUPT_KEY = "pib-voice:interrupt-by-talking";

export function readInterrupt(): boolean {
  try {
    const saved = localStorage.getItem(INTERRUPT_KEY);
    if (saved === "on") return true;
    if (saved === "off") return false;
  } catch {
    // Storage blocked: fall through to the device default.
  }
  try {
    return !(typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches);
  } catch {
    return true;
  }
}

/** Saves the person's choice; blocked storage means it lasts this call only. */
export function saveInterrupt(on: boolean): void {
  try {
    localStorage.setItem(INTERRUPT_KEY, on ? "on" : "off");
  } catch {
    // Storage blocked: the choice lasts this call only.
  }
}
