/**
 * Finds Paperclip's chat boxes in the page and gives each one a mount point for
 * the voice buttons, right before its Send button.
 *
 * The host has no composer slot, so this works from the composers' stable
 * `data-testid`s. Every composer the host renders is matched by one of the
 * selectors below; if a host release renames them the buttons simply do not
 * appear (nothing breaks).
 */

export const MOUNT_ATTR = "data-pib-voice-mount";

/** Composer roots: board chat, issue thread, task chat (its action row). */
export const COMPOSER_SELECTORS = [
  '[data-testid="chat-composer"]',
  '[data-testid="issue-chat-composer"]',
  '[data-testid="task-chat-composer-actions"]',
] as const;

export interface ComposerTarget {
  /** Element the selector matched. */
  root: HTMLElement;
  /** Where the text goes: a textarea or the rich editor's contenteditable. */
  editable: HTMLElement | null;
  /** Send (or Stop) button the voice buttons sit in front of. */
  sendButton: HTMLButtonElement | null;
}

function isOurs(el: Element): boolean {
  return !!el.closest(`[${MOUNT_ATTR}]`);
}

/** The task chat's action row sits beside the editor, not around it. */
function editorScope(root: HTMLElement): HTMLElement {
  if (root.dataset.testid !== "task-chat-composer-actions") return root;
  let node: HTMLElement | null = root.parentElement;
  for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
    if (node.querySelector('[data-testid="task-chat-composer-input"]')) return node;
  }
  return root.parentElement ?? root;
}

/** Outer rounded composer card that the inline live-voice waveform bar replaces while a call is active. */
export function findComposerBox(root: HTMLElement): HTMLElement {
  if (root.dataset.testid === "task-chat-composer-actions") {
    return root.closest<HTMLElement>(".paperclip-task-chat-composer") ?? editorScope(root);
  }
  return root;
}

export function findEditable(root: HTMLElement): HTMLElement | null {
  const scope = editorScope(root);
  const candidates = scope.querySelectorAll<HTMLElement>('textarea, [contenteditable="true"]');
  for (const el of candidates) {
    if (!isOurs(el)) return el;
  }
  return null;
}

function composerButtons(root: HTMLElement): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).filter(
    (b) => !isOurs(b) && !b.closest('[data-testid$="-attachments"]') && !b.closest('[role="dialog"]'),
  );
}

const EXPLICIT_SEND = '[data-testid="task-chat-composer-send"]';
const EXPLICIT_STOP = '[data-testid="task-chat-composer-stop"]';

/** The real Send button, or null. Never Stop: auto-send must not cancel a running agent. */
export function findSendButton(root: HTMLElement): HTMLButtonElement | null {
  const explicit = root.querySelector<HTMLButtonElement>(EXPLICIT_SEND);
  if (explicit) return explicit;
  const named = composerButtons(root).filter((b) => /^send\b/i.test((b.getAttribute("aria-label") ?? b.textContent ?? "").trim()));
  return named.length > 0 ? named[named.length - 1]! : null;
}

/** Where to place our buttons: in front of Send, or of the last control (Stop, an icon-only Send). */
export function findAnchorButton(root: HTMLElement): HTMLButtonElement | null {
  const send = findSendButton(root) ?? root.querySelector<HTMLButtonElement>(EXPLICIT_STOP);
  if (send) return send;
  const buttons = composerButtons(root);
  return buttons.length > 0 ? buttons[buttons.length - 1]! : null;
}

export function describeComposer(root: HTMLElement): ComposerTarget {
  return { root, editable: findEditable(root), sendButton: findSendButton(root) };
}

export function findComposers(doc: ParentNode): HTMLElement[] {
  return Array.from(doc.querySelectorAll<HTMLElement>(COMPOSER_SELECTORS.join(", ")));
}

/**
 * Returns the mount element for a composer, creating or moving it so it sits
 * immediately before the Send button. React keeps its own nodes in order and
 * leaves foreign siblings alone, so the mount survives re-renders; when React
 * replaces the row, the caller sees `isConnected === false` and asks again.
 */
export function ensureMount(root: HTMLElement): HTMLElement {
  const send = findAnchorButton(root);
  const mount = root.querySelector<HTMLElement>(`[${MOUNT_ATTR}]`) ?? newMount(root.ownerDocument);
  if (send?.parentElement) {
    if (mount.nextElementSibling !== send || mount.parentElement !== send.parentElement) {
      send.parentElement.insertBefore(mount, send);
    }
  } else if (mount.parentElement !== root) {
    root.appendChild(mount);
  }
  return mount;
}

/**
 * The New task dialog: a mic (no live voice) in its toolbar, before the "…"
 * menu. The text goes into the field the person last used there (title or
 * description), the description by default.
 */
export const TASK_DIALOG_ANCHOR = '[data-testid="new-issue-more-menu-trigger"]';

export function findTaskDialogs(doc: ParentNode): HTMLElement[] {
  const roots: HTMLElement[] = [];
  for (const anchor of doc.querySelectorAll<HTMLElement>(TASK_DIALOG_ANCHOR)) {
    const root = anchor.closest<HTMLElement>('[role="dialog"]') ?? anchor.parentElement;
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

function newMount(doc: Document): HTMLElement {
  const mount = doc.createElement("span");
  mount.setAttribute(MOUNT_ATTR, "");
  mount.style.display = "inline-flex";
  mount.style.alignItems = "center";
  mount.style.gap = "2px";
  mount.style.flexShrink = "0";
  return mount;
}

export function ensureTaskDialogMount(root: HTMLElement): HTMLElement {
  const anchor = root.querySelector<HTMLElement>(TASK_DIALOG_ANCHOR);
  const mount = root.querySelector<HTMLElement>(`[${MOUNT_ATTR}]`) ?? newMount(root.ownerDocument);
  if (anchor?.parentElement) {
    if (mount.nextElementSibling !== anchor || mount.parentElement !== anchor.parentElement) {
      anchor.parentElement.insertBefore(mount, anchor);
    }
  } else if (mount.parentElement !== root) {
    root.appendChild(mount);
  }
  return mount;
}

function isField(el: Element | null): el is HTMLElement {
  return !!el && !isOurs(el) && (el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable === true || el.getAttribute("contenteditable") === "true");
}

/** Last text field the person used, so a voice note lands where they were typing. */
let lastField: HTMLElement | null = null;

export function trackFieldFocus(doc: Document): () => void {
  const onFocus = (event: FocusEvent) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('textarea, [contenteditable="true"]') : null;
    if (isField(target)) lastField = target;
  };
  doc.addEventListener("focusin", onFocus, true);
  return () => doc.removeEventListener("focusin", onFocus, true);
}

export function taskDialogEditable(root: HTMLElement, last: HTMLElement | null = lastField): HTMLElement | null {
  if (last && last.isConnected && root.contains(last)) return last;
  const description = root.querySelector<HTMLElement>('[contenteditable="true"]');
  if (description && !isOurs(description)) return description;
  const title = root.querySelector<HTMLTextAreaElement>("textarea");
  return title && !isOurs(title) ? title : null;
}

/** How to join a transcript onto what is already typed. */
export function joinText(existing: string, addition: string): string {
  const add = addition.trim();
  if (!add) return existing;
  const base = existing.replace(/\s+$/, "");
  if (!base) return add;
  return `${base}${/\n\s*$/.test(existing) ? "\n" : " "}${add}`;
}

/**
 * Puts text into the composer the way typing would, so the host's React state
 * sees it. Textareas need the native value setter plus an input event; the rich
 * editor (Lexical) takes `insertText` at the caret.
 */
export function insertIntoEditable(editable: HTMLElement, text: string): boolean {
  if (!text.trim()) return false;
  if (editable instanceof HTMLTextAreaElement) {
    const next = joinText(editable.value, text);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (setter) setter.call(editable, next);
    else editable.value = next;
    editable.dispatchEvent(new Event("input", { bubbles: true }));
    editable.focus();
    editable.setSelectionRange(next.length, next.length);
    return true;
  }
  const doc = editable.ownerDocument;
  editable.focus();
  const selection = doc.getSelection();
  if (selection) {
    const range = doc.createRange();
    range.selectNodeContents(editable);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  const existing = (editable.textContent ?? "").trim();
  const piece = existing ? ` ${text.trim()}` : text.trim();
  // execCommand is deprecated but is still the one path every editor treats as typing.
  const ok = typeof doc.execCommand === "function" && doc.execCommand("insertText", false, piece);
  if (!ok) {
    editable.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: piece, bubbles: true, cancelable: true }));
  }
  return true;
}

/** Issue the page is showing, from a URL like /PAR/issues/PAR-123. */
export function issueRefFromPath(pathname: string): string | null {
  const match = /\/issues\/([A-Za-z][A-Za-z0-9]*-\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i.exec(pathname);
  return match ? match[1]!.toUpperCase().replace(/^([0-9A-F-]{36})$/, (id) => id.toLowerCase()) : null;
}
