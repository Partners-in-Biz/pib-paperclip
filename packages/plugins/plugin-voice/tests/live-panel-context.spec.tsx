// @vitest-environment jsdom
/**
 * The panel resolves the call context once (PAR-14996 T2): Start waits at most 3 s for it, a mode switch does not read it
 * again, and the header line and the save target do not follow the route if it changes during the call.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const h = vi.hoisted(() => ({ started: [] as Array<Record<string, unknown>>, stopped: 0, liveProvider: "grok", mode: null as Record<string, unknown> | null }));

vi.mock("../src/ui/actions.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/ui/actions.js")>();
  const answers: Record<string, unknown> = {
    get "get-my-voice-mode"() {
      return h.mode ?? { mode: "direct", provider: "grok", geminiConfigured: false, liveProvider: h.liveProvider };
    },
    "set-my-voice-mode": {},
    get "live-session"() {
      return h.liveProvider === "gemini"
        ? { provider: "gemini", token: "t", url: "wss://gemini.test", voice: "Puck", voiceStyle: "calm and warm", language: "en", keyterms: [], model: "models/gemini-4-live" }
        : { provider: "grok", token: "t", url: "wss://xai.test", voice: "eve", language: "en", keyterms: [] };
    },
  };
  const cache = new Map<string, (p?: unknown) => Promise<unknown>>();
  const useVoiceAction = (key: string) => {
    if (!cache.has(key)) cache.set(key, async () => answers[key] ?? {});
    return cache.get(key)!;
  };
  return { ...real, useVoiceAction };
});
vi.mock("../src/ui/direct-session.js", () => ({
  DirectSession: class {
    constructor(opts: Record<string, unknown>) {
      h.started.push(opts);
    }
    async start() {}
    stop() {
      h.stopped += 1;
    }
    interrupt() {}
  },
}));
vi.mock("../src/ui/live-session.js", () => ({
  LiveSession: class {
    constructor(opts: Record<string, unknown>) {
      h.started.push(opts);
    }
    async start() {}
    stop() {
      h.stopped += 1;
    }
  },
}));
vi.mock("@paperclipai/plugin-sdk/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/plugin-sdk/ui")>()),
  usePluginData: () => ({ data: null, loading: true, error: null, refresh: () => {} }),
}));

const { LivePanel } = await import("../src/ui/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const fetched: string[] = [];
let issueAnswer: "ok" | "never" = "ok";

const AGENTS = [
  { id: "a-ceo", name: "PiB", role: "ceo", status: "idle" },
  { id: "a-dev", name: "Sam", role: "engineer", status: "idle" },
];
const ISSUE = { id: "i9", identifier: "PAR-9", title: "Fix login", status: "todo", description: "d", assigneeAgentId: "a-dev", visibility: "open", privacyParentIssueId: null, projectId: null, project: null };
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeEach(() => {
  Element.prototype.scrollTo = () => {};
  h.started.length = 0;
  h.stopped = 0;
  h.liveProvider = "grok";
  h.mode = null;
  fetched.length = 0;
  issueAnswer = "ok";
  window.history.pushState({}, "", "/PAR/issues/PAR-9");
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = String(url).replace(/^\/api/, "");
      fetched.push(path);
      if (path === `/companies/${COMPANY}/agents`) return Promise.resolve(json(AGENTS));
      if (path === "/auth/get-session") return Promise.resolve(json({ user: { name: "Peet" } }));
      if (path.startsWith(`/companies/${COMPANY}/issues?`)) return Promise.resolve(json([{ identifier: "PAR-77", title: "Ship the voice call", priority: "critical", status: "todo" }]));
      if (path.startsWith("/issues/i9/comments")) return Promise.resolve(json([]));
      if (path === "/issues/chat-7") return Promise.resolve(json({ id: "c7", identifier: "PAR-7" }));
      if (path === "/issues/PAR-9") return issueAnswer === "never" ? new Promise(() => {}) : Promise.resolve(json(ISSUE));
      return Promise.resolve(json({}));
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ctxOf = (i: number) => h.started[i]!.context as { kind: string; issueRef?: string; saveRef?: string; agentId: string | null };
const flush = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
const audioContext = { state: "running", close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as unknown as AudioContext;
const mount = (composerRoot?: HTMLElement | null) =>
  act(() =>
    root.render(
      <LivePanel
        companyId={COMPANY}
        userId="u1"
        audioContext={audioContext}
        wakeLock={null}
        wakeNotice={null}
        composerRoot={composerRoot}
        onClose={() => {}}
        onSwitch={() => {}}
      />,
    ),
  );

describe("LivePanel call context", () => {
  it("names the live mode after the company's liveProvider (PAR-16215)", async () => {
    const label = () => document.querySelector<HTMLOptionElement>('select[data-pib-voice="mode"] option[value="classic"]')?.textContent;
    await mount();
    await flush();
    expect(label()).toBe("Conversation (Grok live)");
    act(() => root.unmount());
    root = createRoot(container);
    h.liveProvider = "gemini";
    await mount();
    await flush();
    expect(label()).toBe("Conversation (Gemini Live)");
    // PAR-16828: the conversation is the first option.
    expect(document.querySelector<HTMLOptionElement>('select[data-pib-voice="mode"] option')?.value).toBe("classic");
  });

  it("Gemini Live hands the call its briefing as conversation instructions; Grok live gets none (PAR-16828)", async () => {
    window.history.pushState({}, "", "/PAR/chats/pib");
    h.liveProvider = "gemini";
    h.mode = { mode: "classic", geminiConfigured: true, liveProvider: "gemini" };
    await mount();
    await flush();
    const gemini = h.started.at(-1) as { conversation?: { instructions: string }; instructions: string };
    expect(gemini.conversation).toBeDefined();
    const text = gemini.conversation!.instructions;
    expect(text).toContain("post_to_agent");
    expect(text).toContain("You speak for PiB, ceo");
    expect(text).toContain("You are talking with Peet.");
    expect(text).toContain("PAR-77 (critical, todo): Ship the voice call");
    // The relay prompt stays for a move to Grok mid-call.
    expect(gemini.instructions).not.toContain("post_to_agent");

    act(() => root.unmount());
    root = createRoot(container);
    h.started.length = 0;
    h.liveProvider = "grok";
    h.mode = { mode: "classic", geminiConfigured: true, liveProvider: "grok" };
    await mount();
    await flush();
    expect(h.started.at(-1)).not.toHaveProperty("conversation");
    expect(fetched.filter((p) => p === "/auth/get-session")).toHaveLength(1);
  });

  it("a chat-page call saves to the chat issue the session resolved, and shows the wait for chunk 0 (PAR-15051)", async () => {
    window.history.pushState({}, "", "/PAR/chats/pib");
    await mount();
    await flush();
    expect(ctxOf(0).kind).toBe("chat");
    const opts = h.started[0]! as Record<string, (...args: unknown[]) => unknown>;
    const call = { entries: [{ who: "you", text: "Hi", at: Date.now() }], startedAt: Date.now(), endedAt: Date.now() };
    await act(async () => {
      opts.onTarget!({ issueId: "chat-7", ref: "PAR-7", agentName: "PiB", agentId: "a-ceo" });
      await opts.onAutosave!(call);
    });
    expect(fetched).toContain("/issues/chat-7");
    expect(fetched.some((p) => p.startsWith("/issues/c7/documents/live-chat-transcript-"))).toBe(true);
    expect(fetched).not.toContain("/issues/c7/comments");
    await act(async () => {
      opts.onEnd!(call, []);
    });
    await flush();
    expect(fetched).toContain("/issues/c7/comments");

    await act(async () => {
      opts.onState!("speaking");
      opts.onVoicing!(Date.now() - 3_200);
    });
    expect(document.body.textContent).toContain("Voicing the reply… 3 s");
    await act(async () => {
      opts.onVoicing!(null);
    });
    expect(document.body.textContent).not.toContain("Voicing the reply");
  });

  it("after the post the panel says the agent is thinking and counts the seconds; it clears for the reply (PAR-15051 M1)", async () => {
    await mount();
    await flush();
    const opts = h.started[0]! as Record<string, (...args: unknown[]) => unknown>;
    await act(async () => {
      opts.onState!("sending");
    });
    expect(document.body.textContent).toContain("Sending…");
    await act(async () => {
      opts.onState!("working");
      opts.onWaiting!(Date.now() - 5_200);
    });
    expect(document.body.textContent).toContain("Sam is thinking… 5 s");
    expect(document.body.textContent).not.toContain("Sending…");
    await act(async () => {
      opts.onWaiting!(null);
      opts.onState!("speaking");
    });
    expect(document.body.textContent).not.toContain("is thinking");
  });

  it("a task-target call says the words post on the task, and its hang-up save is the document only (PAR-15051 T1b)", async () => {
    await mount();
    await flush();
    const opts = h.started[0]! as Record<string, (...args: unknown[]) => unknown>;
    await act(async () => {
      opts.onTarget!({ kind: "task", issueId: "i9", ref: "PAR-9", agentName: "Sam", agentId: "a-dev" });
    });
    expect(document.querySelector("[data-pib-voice=posts-on]")?.textContent).toBe("Your words post on PAR-9 as your comments. Sam is woken on each turn.");
    expect(document.body.textContent).not.toContain("About PAR-9");
    // The task moved on mid-call: the turn went to the chat, and the header goes back to "About".
    await act(async () => {
      opts.onTarget!({ kind: "chat", issueId: "chat-7", ref: "PAR-7", agentName: "Sam", agentId: "a-dev" });
    });
    expect(document.querySelector("[data-pib-voice=posts-on]")).toBeNull();
    expect(document.body.textContent).toContain("About PAR-9");
    const call = { entries: [{ who: "you", text: "Hi", at: Date.now() }], startedAt: Date.now(), endedAt: Date.now() };
    await act(async () => {
      opts.onEnd!(call, []);
    });
    await flush();
    expect(fetched.some((p) => p.startsWith("/issues/i9/documents/live-chat-transcript-"))).toBe(true);
    expect(fetched).not.toContain("/issues/i9/comments");
  });

  it("reads the task once, talks to its assignee, and keeps the header and save target when the route changes", async () => {
    await mount();
    await flush();
    expect(h.started).toHaveLength(1);
    expect(ctxOf(0)).toMatchObject({ kind: "task", issueRef: "PAR-9", saveRef: "PAR-9", agentId: "a-dev" });
    expect(document.body.textContent).toContain("Talking with Sam");
    expect(document.body.textContent).toContain("About PAR-9");

    // The person navigates to a chat page mid-call, then switches mode.
    window.history.pushState({}, "", "/PAR/chats/pib");
    const select = document.querySelector<HTMLSelectElement>("[data-pib-voice=mode]")!;
    await act(async () => {
      select.value = "classic";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(h.stopped).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).toContain("About PAR-9");
    expect(fetched.filter((p) => p === "/issues/PAR-9")).toHaveLength(1);
    expect(fetched.filter((p) => p.startsWith("/issues/i9/comments"))).toHaveLength(1);
  });

  it("an unanswered task read lets the call start at 3 s with the default agent and the identifier only", async () => {
    vi.useFakeTimers();
    issueAnswer = "never";
    await mount();
    await flush();
    expect(h.started).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await flush();
    expect(h.started).toHaveLength(1);
    expect(ctxOf(0)).toMatchObject({ kind: "task", agentId: "a-ceo", saveRef: "PAR-9" });
    expect((h.started[0]!.context as { block: unknown }).block).toBeNull();
  });

  it("a chat page gets no task and no save target", async () => {
    window.history.pushState({}, "", "/PAR/chats/sam");
    await mount();
    await flush();
    expect(ctxOf(0)).toMatchObject({ kind: "chat", agentId: "a-dev" });
    expect(ctxOf(0).saveRef).toBeUndefined();
    expect(document.body.textContent).not.toContain("About PAR");
  });

  it("wires conversation.instructions with briefing for Gemini Live and omits it for Grok live (PAR-16828)", async () => {
    window.history.pushState({}, "", "/PAR/chats/pib");
    h.liveProvider = "gemini";
    h.mode = { mode: "classic", geminiConfigured: true, liveProvider: "gemini" };
    await mount();
    await flush();
    const geminiOpts = h.started.at(-1)! as { conversation?: { instructions: string } };
    expect(geminiOpts.conversation?.instructions).toContain("PiB");
    expect(geminiOpts.conversation?.instructions).toContain("post_to_agent");
    expect(geminiOpts.conversation?.instructions).toContain("Voice style and tone: calm and warm");

    act(() => root.unmount());
    root = createRoot(container);
    h.started.length = 0;
    h.liveProvider = "grok";
    h.mode = { mode: "classic", geminiConfigured: false, liveProvider: "grok" };
    await mount();
    await flush();
    const grokOpts = h.started.at(-1)! as { conversation?: { instructions: string } };
    expect(grokOpts.conversation).toBeUndefined();
  });

  it("mounts inline inside the composer box with audio waveform, keeps page unobstructed, and docks when navigating away", async () => {
    window.history.pushState({}, "", "/PAR/chats/pib");
    h.liveProvider = "gemini";
    h.mode = { mode: "classic", geminiConfigured: true, liveProvider: "gemini" };
    const composerBox = document.createElement("div");
    composerBox.className = "paperclip-task-chat-composer";
    const actions = document.createElement("div");
    actions.dataset.testid = "task-chat-composer-actions";
    composerBox.appendChild(actions);
    document.body.appendChild(composerBox);

    await mount(actions);
    await flush();
    const bar = composerBox.querySelector<HTMLElement>('[data-pib-voice="inline-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.dataset.pibVoiceLayout).toBe("inline");
    expect(bar?.getAttribute("aria-modal")).toBeNull();
    expect(bar?.querySelector('[data-pib-voice="waveform"]')).not.toBeNull();

    // Live agent lookup activity shows directly in the inline waveform bar.
    const opts = h.started.at(-1)! as Record<string, (...args: unknown[]) => unknown>;
    await act(async () => {
      opts.onState!("listening");
      opts.onActivity!("Checking calendar…");
    });
    expect(bar?.textContent).toContain("Checking calendar…");
    expect(bar?.querySelector('[data-pib-voice="waveform"]')?.getAttribute("data-pib-voice-wave-mode")).toBe("working");

    // Navigating away removes the composer box -> bar gracefully docks as a compact non-modal pill.
    await act(async () => {
      composerBox.remove();
      await Promise.resolve();
    });
    await flush();
    const docked = document.querySelector<HTMLElement>('[data-pib-voice="inline-bar"]');
    expect(docked).not.toBeNull();
    expect(docked?.dataset.pibVoiceLayout).toBe("docked");
    expect(docked?.getAttribute("aria-modal")).toBeNull();
  });

  it("includes task description and recent task comments in Gemini Live briefing when started on a task page (0.5.3)", async () => {
    window.history.pushState({}, "", "/PAR/issues/PAR-9");
    h.liveProvider = "gemini";
    h.mode = { mode: "classic", geminiConfigured: true, liveProvider: "gemini" };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const path = String(url).replace(/^\/api/, "");
        if (path === `/companies/${COMPANY}/agents`) return Promise.resolve(json(AGENTS));
        if (path === "/auth/get-session") return Promise.resolve(json({ user: { name: "Peet" } }));
        if (path.startsWith(`/companies/${COMPANY}/issues?`)) return Promise.resolve(json([]));
        if (path.startsWith(`/companies/${COMPANY}/approvals`)) return Promise.resolve(json([]));
        if (path === "/issues/PAR-9" || path === "/issues/i9") {
          return Promise.resolve(json({ ...ISSUE, description: "Login breaks on iOS Safari.", priority: "high" }));
        }
        if (path.startsWith("/issues/i9/comments")) {
          return Promise.resolve(
            json([
              { body: "Confirmed reproducible on iPhone 15.", authorAgentId: "a-dev", createdAt: "2026-12-07T06:20:00Z" },
              { body: "Please check login on mobile.", authorUserId: "u1", createdAt: "2026-12-07T06:05:00Z" },
            ]),
          );
        }
        if (path === `/companies/${COMPANY}/chats/a-dev`) return Promise.resolve(json({ id: "chat-7", identifier: "PAR-7", assigneeAgentId: "a-dev" }));
        if (path.startsWith("/issues/chat-7/comments")) return Promise.resolve(json([]));
        return Promise.resolve(json({}));
      }),
    );

    await mount(null);
    await flush();
    const gemini = h.started.at(-1) as { conversation?: { instructions: string } };
    const instructions = gemini.conversation?.instructions ?? "";
    expect(instructions).toContain('Current task PAR-9: "Fix login" (high, todo, assigned to Sam).');
    expect(instructions).toContain("Task description: Login breaks on iOS Safari.");
    expect(instructions).toContain("Last 8 comments on PAR-9, oldest first:");
    expect(instructions).toContain("Peet (06:05 UTC): Please check login on mobile.");
    expect(instructions).toContain("Sam (06:20 UTC): Confirmed reproducible on iPhone 15.");
    // Opened with composerRoot=null (floating button) -> bar mounts docked cleanly.
    const bar = document.querySelector<HTMLElement>('[data-pib-voice="inline-bar"]');
    expect(bar?.dataset.pibVoiceLayout).toBe("docked");
  });
});
