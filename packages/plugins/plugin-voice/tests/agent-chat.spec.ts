import { describe, expect, it, vi } from "vitest";
import { AgentChat, agentRefFromPath, chatBody, defaultAgent, taskTargetAgent, type ApiClient } from "../src/ui/agent-chat.js";
import { plainChatContext, type TaskCallContext } from "../src/ui/call-context.js";
import { buildInstructions } from "../src/ui/live-instructions.js";

const AGENTS = [
  { id: "a-dev", name: "Developer", role: "engineer", status: "idle" },
  { id: "a-old", name: "Old CEO", role: "ceo", status: "terminated" },
  { id: "a-ceo", name: "PiB", role: "ceo", status: "idle" },
];

function fakeApi(overrides: { failComments?: number; task?: Record<string, unknown> } = {}) {
  let commentFailures = overrides.failComments ?? 0;
  // The call's task i9 as re-read before each turn; done by default, so the turn takes the chat path.
  const task: Record<string, unknown> = { status: "done", assigneeAgentId: "a-ceo", assigneeUserId: null, ...overrides.task };
  const get = vi.fn(async (path: string) => {
    if (path === "/companies/c1/agents") return AGENTS;
    if (path === "/issues/i9") return { ...task };
    throw new Error(`unexpected GET ${path}`);
  });
  const post = vi.fn(async (path: string, _body: unknown) => {
    if (path.startsWith("/companies/c1/chats/")) return { id: "chat-1", identifier: "PAR-1558", assigneeAgentId: "a-ceo" };
    if (path === "/issues/i9/comments") return { id: `task-c${post.mock.calls.length}`, createdAt: "2026-11-29T10:00:00.000Z" };
    if (path === "/issues/chat-1/comments") {
      if (commentFailures > 0) {
        commentFailures--;
        throw new Error("network");
      }
      return { id: "comment-1" };
    }
    throw new Error(`unexpected POST ${path}`);
  });
  return { api: { get, post } as unknown as ApiClient, get, post, task };
}

describe("agent chat routing", () => {
  it("reads the agent from an Agent Chat page only", () => {
    expect(agentRefFromPath("/PAR/chats/pib")).toBe("pib");
    expect(agentRefFromPath("/PAR/chats/senior%20dev?x=1")).toBe("senior dev");
    expect(agentRefFromPath("/PAR/issues/PAR-12")).toBeNull();
  });

  it("defaults to the active CEO", () => {
    expect(defaultAgent(AGENTS)?.id).toBe("a-ceo");
    expect(defaultAgent([AGENTS[0]!])?.id).toBe("a-dev");
    expect(defaultAgent([])).toBeNull();
  });

  it("keeps the spoken words and says where they came from", () => {
    const none = { about: null, direct: false, block: null };
    expect(chatBody(" create a task for Kai ", { ...none, about: "from PAR-9" })).toBe("create a task for Kai\n\n_Sent by voice from PAR-9._");
    expect(chatBody("hi", none)).toBe("hi\n\n_Sent by voice._");
    expect(chatBody("hi", { ...none, direct: true })).toBe("hi\n\n_Sent by voice: reply in short spoken sentences._");
    expect(chatBody("hi", { about: "from PAR-9", direct: true, block: null })).toBe("hi\n\n_Sent by voice from PAR-9: reply in short spoken sentences._");
  });

  it("puts the block between the words and the footer", () => {
    expect(chatBody("hi", { about: "about PAR-9", direct: false, block: "BLOCK" })).toBe("hi\n\nBLOCK\n\n_Sent by voice about PAR-9._");
  });

  it("posts each turn as a comment on the agent's chat issue, ensuring the chat once", async () => {
    const { api, post } = fakeApi();
    const chat = new AgentChat({ api, companyId: "c1", agentRef: null, context: plainChatContext() });
    const first = await chat.submit("create a task", "11111111-1111-4111-8111-111111111111");
    await chat.submit("and another", "22222222-2222-4222-8222-222222222222");
    expect(first).toEqual({ kind: "chat", issueId: "chat-1", ref: "PAR-1558", agentName: "PiB", agentId: "a-ceo" });
    const chatCalls = post.mock.calls.filter(([p]) => String(p).includes("/chats/"));
    expect(chatCalls).toEqual([["/companies/c1/chats/a-ceo", {}]]);
    const comments = post.mock.calls.filter(([p]) => p === "/issues/chat-1/comments");
    expect(comments.map(([, b]) => b)).toEqual([
      { body: "create a task\n\n_Sent by voice._", clientRequestId: "11111111-1111-4111-8111-111111111111" },
      { body: "and another\n\n_Sent by voice._", clientRequestId: "22222222-2222-4222-8222-222222222222" },
    ]);
  });

  it("uses a named agent from the page as given", async () => {
    const { api, post } = fakeApi();
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "pib", context: plainChatContext() });
    await chat.submit("ping", "33333333-3333-4333-8333-333333333333");
    expect(post.mock.calls[0]).toEqual(["/companies/c1/chats/pib", {}]);
  });

  it("retries a failed chat lookup on the next send", async () => {
    const { api, post } = fakeApi();
    post.mockRejectedValueOnce(new Error("503"));
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "pib", context: plainChatContext() });
    await expect(chat.submit("one", "44444444-4444-4444-8444-444444444444")).rejects.toThrow("503");
    await expect(chat.submit("one", "44444444-4444-4444-8444-444444444444")).resolves.toMatchObject({ issueId: "chat-1" });
  });
});

function taskCtx(over: Partial<TaskCallContext> = {}): TaskCallContext {
  return { kind: "task", agentId: "a-ceo", agentRef: "a-ceo", blockSent: false, notes: [], issueRef: "PAR-9", issueId: "i9", aboutLine: 'about PAR-9: "T"', block: "BLOCK", saveRef: "PAR-9", ...over };
}

describe("task context on the first sent turn", () => {
  const bodies = (post: ReturnType<typeof fakeApi>["post"]) => post.mock.calls.filter(([p]) => p === "/issues/chat-1/comments").map(([, b]) => (b as { body: string }).body);

  it("carries the block once, then starts each later turn with (About PAR-x.)", async () => {
    const { api, post } = fakeApi();
    const context = taskCtx();
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context });
    await chat.submit("one", "11111111-1111-4111-8111-111111111111");
    await chat.submit("two", "22222222-2222-4222-8222-222222222222");
    const [first, second] = bodies(post);
    expect(first).toBe('one\n\nBLOCK\n\n_Sent by voice about PAR-9: "T"._');
    expect(second).toBe('(About PAR-9.)\n\ntwo\n\n_Sent by voice about PAR-9: "T"._');
    expect(context.blockSent).toBe(true);
  });

  it("sets blockSent only when a POST returns a row, and a new AgentChat on the same context does not resend", async () => {
    const { api, post } = fakeApi({ failComments: 1 });
    const context = taskCtx();
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context });
    await expect(chat.submit("one", "11111111-1111-4111-8111-111111111111")).rejects.toThrow("network");
    expect(context.blockSent).toBe(false);
    await chat.submit("one", "11111111-1111-4111-8111-111111111111");
    expect(context.blockSent).toBe(true);
    const switched = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context });
    await switched.submit("again", "33333333-3333-4333-8333-333333333333");
    const sent = bodies(post);
    expect(sent[1]).toContain("BLOCK");
    expect(sent[2]).not.toContain("BLOCK");
  });

  it("never carries a block on a chat", async () => {
    const { api, post } = fakeApi();
    await new AgentChat({ api, companyId: "c1", agentRef: "pib", context: plainChatContext("pib") }).submit("hi", "44444444-4444-4444-8444-444444444444");
    expect(bodies(post)[0]).toBe("hi\n\n_Sent by voice._");
  });
});

describe("task target (PAR-15051 T1b)", () => {
  const taskBodies = (post: ReturnType<typeof fakeApi>["post"]) => post.mock.calls.filter(([p]) => p === "/issues/i9/comments").map(([, b]) => (b as { body: string }).body);
  const chatBodies = (post: ReturnType<typeof fakeApi>["post"]) => post.mock.calls.filter(([p]) => p === "/issues/chat-1/comments").map(([, b]) => (b as { body: string }).body);

  it("is the task only for todo, in_progress and in_review with the task's own active agent", () => {
    const ceo = { status: "todo", assigneeAgentId: "a-ceo" };
    for (const status of ["todo", "in_progress", "in_review"]) expect(taskTargetAgent({ ...ceo, status }, AGENTS)?.id).toBe("a-ceo");
    for (const status of ["done", "cancelled", "blocked", "backlog", null]) expect(taskTargetAgent({ ...ceo, status }, AGENTS)).toBeNull();
    // A person assignee, an inactive agent, and an agent not on this person's list all take the chat path.
    expect(taskTargetAgent({ status: "todo", assigneeAgentId: null, assigneeUserId: "u1" }, AGENTS)).toBeNull();
    expect(taskTargetAgent({ status: "todo", assigneeAgentId: "a-old" }, AGENTS)).toBeNull();
    expect(taskTargetAgent({ status: "todo", assigneeAgentId: "a-gone" }, AGENTS)).toBeNull();
  });

  it("posts the words and the spoken footer on the task, no block, no chat, after a task read each turn", async () => {
    const { api, post, get } = fakeApi({ task: { status: "in_progress" } });
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context: taskCtx(), direct: true });
    expect(await chat.begin()).toMatchObject({ kind: "task", issueId: "i9", ref: "PAR-9", agentId: "a-ceo" });
    const one = await chat.post(" one ", "id-1");
    await chat.post("two", "id-2");
    expect(one).toMatchObject({ target: { kind: "task", issueId: "i9" }, commentId: expect.stringMatching(/^task-c/), note: null });
    expect(taskBodies(post)).toEqual(["one\n\n_Sent by voice: reply in short spoken sentences._", "two\n\n_Sent by voice: reply in short spoken sentences._"]);
    expect(post.mock.calls.some(([p]) => String(p).includes("/chats/"))).toBe(false);
    expect(get.mock.calls.filter(([p]) => p === "/issues/i9")).toHaveLength(3);
  });

  it("takes the chat path from the start for a done task, with no note", async () => {
    const { api, post } = fakeApi();
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context: taskCtx() });
    expect(await chat.begin()).toMatchObject({ kind: "chat", issueId: "chat-1" });
    expect((await chat.post("one", "id-1")).note).toBeNull();
    expect(taskBodies(post)).toEqual([]);
    expect(chatBodies(post)[0]).toContain("BLOCK");
  });

  it("moves to the chat with a note when the task is closed mid-call; the block goes with the first chat turn", async () => {
    const { api, post, task } = fakeApi({ task: { status: "todo" } });
    const context = taskCtx();
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context });
    await chat.begin();
    await chat.post("one", "id-1");
    task.status = "done";
    const two = await chat.post("two", "id-2");
    expect(two.target.kind).toBe("chat");
    expect(two.note).toBe("PAR-9 is now done, so this turn went to your chat with PiB.");
    const three = await chat.post("three", "id-3");
    expect(three.note).toBeNull();
    expect(chatBodies(post)).toEqual(['two\n\nBLOCK\n\n_Sent by voice about PAR-9: "T"._', '(About PAR-9.)\n\nthree\n\n_Sent by voice about PAR-9: "T"._']);
    // The assignee moving to a person reads the same way.
    task.status = "todo";
    await chat.post("four", "id-4");
    Object.assign(task, { assigneeAgentId: null, assigneeUserId: "u1" });
    expect((await chat.post("five", "id-5")).note).toBe("PAR-9 is now assigned to a person, so this turn went to your chat with PiB.");
  });

  it("follows a reassignment to another active agent", async () => {
    const { api, task } = fakeApi({ task: { status: "todo" } });
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context: taskCtx() });
    await chat.post("one", "id-1");
    task.assigneeAgentId = "a-dev";
    expect((await chat.post("two", "id-2")).target).toMatchObject({ kind: "task", agentId: "a-dev", agentName: "Developer" });
  });

  it.each([403, 404, 409, 422])("a task POST %i posts once on the chat with a note; a retry stays on the chat", async (code) => {
    const { api, post } = fakeApi({ task: { status: "todo" } });
    post.mockImplementationOnce(async (path: string) => {
      if (path !== "/issues/i9/comments") throw new Error(`unexpected ${path}`);
      throw Object.assign(new Error("refused"), { status: code });
    });
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context: taskCtx() });
    const one = await chat.post("one", "id-1");
    expect(one.target.kind).toBe("chat");
    expect(one.note).toBe(`could not post on PAR-9 (${code}); sent to your chat with PiB.`);
    await chat.post("one", "id-1");
    expect(chatBodies(post)).toHaveLength(2);
    expect(post.mock.calls.filter(([, b]) => (b as { clientRequestId?: string })?.clientRequestId === "id-1").map(([p]) => p)).toEqual(["/issues/i9/comments", "/issues/chat-1/comments", "/issues/chat-1/comments"]);
  });

  it("a task POST 500 is thrown for the caller's retry, which goes to the task again without a second gate read", async () => {
    const { api, post, get } = fakeApi({ task: { status: "todo" } });
    post.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context: taskCtx() });
    await expect(chat.post("one", "id-1")).rejects.toThrow("boom");
    expect((await chat.post("one", "id-1")).target.kind).toBe("task");
    expect(get.mock.calls.filter(([p]) => p === "/issues/i9")).toHaveLength(1);
  });
});

describe("chat route 404 fallback", () => {
  it("falls back to the default agent once and says who was unreachable", async () => {
    const { api, post } = fakeApi();
    post.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Agent not found"), { status: 404 });
    });
    const chat = new AgentChat({ api, companyId: "c1", agentRef: "a-dev", context: plainChatContext("a-dev") });
    const target = await chat.resolve();
    expect(post.mock.calls.filter(([p]) => String(p).includes("/chats/")).map(([p]) => p)).toEqual(["/companies/c1/chats/a-dev", "/companies/c1/chats/a-ceo"]);
    expect(target.agentName).toBe("PiB");
    expect(target.fellBack).toEqual({ from: "Developer" });
  });

  it("does not fall back on other errors, or when the default agent itself is missing", async () => {
    const { api, post } = fakeApi();
    post.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    await expect(new AgentChat({ api, companyId: "c1", agentRef: "a-dev", context: plainChatContext("a-dev") }).resolve()).rejects.toThrow("boom");
    post.mockRejectedValueOnce(Object.assign(new Error("Agent not found"), { status: 404 }));
    await expect(new AgentChat({ api, companyId: "c1", agentRef: "a-ceo", context: plainChatContext("a-ceo") }).resolve()).rejects.toThrow("Agent not found");
  });
});

describe("live instructions", () => {
  it("make the voice a relay, not a second agent with its own tools", () => {
    const text = buildInstructions({ personName: "Peet", companyName: "Partners in Biz", pageIssueRef: "PAR-12", now: new Date("2026-10-25T10:00:00Z") });
    expect(text).toContain("PAR-12");
    expect(text).toContain("Partners in Biz");
    expect(text).toContain("passed automatically");
    expect(text).toContain("[Update]");
    expect(text).toContain("[Status]");
    expect(text).not.toContain("confirmationId");
    expect(text).not.toMatch(/call (them|the tools)/i);
  });
});

describe("voice comment field", () => {
  const VOICE = { version: 1, voice: { mode: "direct" }, sections: [] };
  function api(health: () => Promise<unknown>) {
    const post = vi.fn(async (path: string, _body: unknown) => (path.startsWith("/companies/") ? { id: "chat-1", assigneeAgentId: "a-ceo" } : { id: "c1" }));
    const get = vi.fn(async (path: string) => (path === "/health" ? health() : AGENTS));
    return { api: { get, post } as unknown as ApiClient, post, get };
  }
  const commentBody = (post: ReturnType<typeof api>["post"]) => post.mock.calls.find((c) => c[0] === "/issues/chat-1/comments")![1] as Record<string, unknown>;
  const ok = async () => ({ status: "ok", capabilities: { voiceCommentMetadata: 1 } });

  it("marks a Direct spoken turn when the server reports the capability, and keeps the footer", async () => {
    const a = api(ok);
    await new AgentChat({ api: a.api, companyId: "c1", agentRef: null, context: plainChatContext(), direct: true }).post("hi", "id-1");
    expect(commentBody(a.post).metadata).toEqual(VOICE);
    expect(String(commentBody(a.post).body)).toContain("_Sent by voice");
  });

  it("posts as before when the capability is absent or the health read fails", async () => {
    for (const health of [async () => ({ status: "ok" }), async () => { throw new Error("down"); }, async () => null]) {
      const a = api(health);
      await new AgentChat({ api: a.api, companyId: "c1", agentRef: null, context: plainChatContext(), direct: true }).post("hi", "id-1");
      expect("metadata" in commentBody(a.post)).toBe(false);
    }
  });

  it("never marks a typed or classic turn, and reads health once per call", async () => {
    const a = api(ok);
    const classic = new AgentChat({ api: a.api, companyId: "c1", agentRef: null, context: plainChatContext() });
    await classic.post("hi", "id-1");
    expect("metadata" in commentBody(a.post)).toBe(false);
    expect(a.get.mock.calls.some((c) => c[0] === "/health")).toBe(false);
    const b = api(ok);
    const direct = new AgentChat({ api: b.api, companyId: "c1", agentRef: null, context: plainChatContext(), direct: true });
    await direct.post("one", "id-2");
    await direct.post("two", "id-3");
    expect(b.get.mock.calls.filter((c) => c[0] === "/health")).toHaveLength(1);
  });
});
