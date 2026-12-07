import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { STUDIO_ACCESS_TABLE } from "../src/access-table.js";
import { getStudioAgentChat, resetStudioAgentChat, sendStudioAgentChat } from "../src/agent-chat.js";

function makeFakeCtx() {
  const store = new Map<string, unknown>();
  const issues = new Map<string, { id: string; identifier: string; title: string; status: string; assigneeAgentId: string | null }>();
  const comments = new Map<string, Array<{ id: string; body: string; authorAgentId: string | null; authorUserId: string | null; authorName?: string; createdAt: string }>>();
  let seq = 0;

  const requestWakeup = vi.fn(async () => ({ ok: true }));
  const ctx = {
    db: {
      namespace: "plugin_studio",
      query: vi.fn(async (sql: string) => {
        if (sql.includes("video_edits")) {
          return [{
            id: "edit-1",
            company_id: "comp-1",
            title: "Waterfall Launch",
            revision: 4,
            client_kind: null,
            client_ref: null,
            client_name: null,
            doc: { schemaVersion: 6, project: { size: "9:16", width: 1080, height: 1920, fps: 30 }, tracks: [] },
            duration_s: 6,
            created_at: "2026-12-07T10:00:00Z",
            updated_at: "2026-12-07T10:05:00Z",
          }];
        }
        return [];
      }),
    },
    state: {
      get: vi.fn(async ({ scopeId, namespace, stateKey }: { scopeId?: string; namespace?: string; stateKey: string }) => store.get(`${scopeId}:${namespace}:${stateKey}`) ?? null),
      set: vi.fn(async ({ scopeId, namespace, stateKey }: { scopeId?: string; namespace?: string; stateKey: string }, val: unknown) => {
        store.set(`${scopeId}:${namespace}:${stateKey}`, val);
      }),
      delete: vi.fn(async ({ scopeId, namespace, stateKey }: { scopeId?: string; namespace?: string; stateKey: string }) => {
        store.delete(`${scopeId}:${namespace}:${stateKey}`);
      }),
    },
    agents: {
      list: vi.fn(async () => [{ id: "agent-cleo", name: "Cleo" }]),
    },
    issues: {
      create: vi.fn(async (input: { title: string; assigneeAgentId?: string; status?: string }) => {
        const id = `iss-${++seq}`;
        const row = { id, identifier: `PAR-${100 + seq}`, title: input.title, status: input.status ?? "todo", assigneeAgentId: input.assigneeAgentId ?? null };
        issues.set(id, row);
        comments.set(id, []);
        return row;
      }),
      get: vi.fn(async (id: string) => issues.get(id) ?? null),
      listComments: vi.fn(async (id: string) => comments.get(id) ?? []),
      createComment: vi.fn(async (id: string, body: string) => {
        const c = { id: `c-${++seq}`, body, authorAgentId: null, authorUserId: null, createdAt: "2026-12-07T10:06:00Z" };
        comments.get(id)?.push(c);
        return c;
      }),
      requestWakeup,
    },
  } as unknown as PluginContext;

  return { ctx, comments, requestWakeup };
}

describe("Studio live Agent Chat backend", () => {
  it("registers studio-chat actions in STUDIO_ACCESS_TABLE", () => {
    expect(STUDIO_ACCESS_TABLE["studio-chat-get"]).toEqual({ resource: "studio.work", action: "view" });
    expect(STUDIO_ACCESS_TABLE["studio-chat-send"]).toEqual({ resource: "studio.work", action: "create" });
    expect(STUDIO_ACCESS_TABLE["studio-chat-reset"]).toEqual({ resource: "studio.work", action: "create" });
  });

  it("starts a linked issue thread, wakes the agent, handles follow-up replies, and resets cleanly", async () => {
    const { ctx, comments, requestWakeup } = makeFakeCtx();

    const empty = await getStudioAgentChat(ctx, "comp-1", { targetKind: "video_edit", targetId: "edit-1" });
    expect(empty.thread).toBeNull();
    expect(empty.targetRevision).toBe(4);

    const started = await sendStudioAgentChat(ctx, "comp-1", {
      targetKind: "video_edit",
      targetId: "edit-1",
      assigneeAgentId: "agent-cleo",
      message: "Reframe to fill 9:16 and add a Hook Stat intro.",
    });
    expect(started.thread?.identifier).toBe("PAR-101");
    expect(started.thread?.assigneeName).toBe("Cleo");
    expect(started.thread?.messages).toHaveLength(1);
    expect(started.thread?.messages[0]?.role).toBe("user");
    expect(requestWakeup).toHaveBeenCalledTimes(1);

    // Simulate Cleo replying on the issue
    comments.get(started.thread!.issueId)!.push({
      id: "c-agent-1",
      body: "Done — reframed to 9:16 and added Hook Stat intro.",
      authorAgentId: "agent-cleo",
      authorUserId: null,
      createdAt: "2026-12-07T10:07:00Z",
    });

    const replied = await sendStudioAgentChat(ctx, "comp-1", {
      targetKind: "video_edit",
      targetId: "edit-1",
      message: "Awesome! Add a whoosh SFX at 0:02 too.",
    });
    expect(replied.thread?.messages.map((m) => m.role)).toEqual(["user", "agent", "user"]);
    expect(replied.thread?.messages[1]?.authorName).toBe("Cleo");
    expect(requestWakeup).toHaveBeenCalledTimes(2);

    await resetStudioAgentChat(ctx, "comp-1", { targetKind: "video_edit", targetId: "edit-1" });
    const afterReset = await getStudioAgentChat(ctx, "comp-1", { targetKind: "video_edit", targetId: "edit-1" });
    expect(afterReset.thread).toBeNull();
  });

  it("PAR-17088: each wake a person's chat message causes names that person", async () => {
    const { ctx, requestWakeup } = makeFakeCtx();
    await sendStudioAgentChat(
      ctx,
      "comp-1",
      { targetKind: "video_edit", targetId: "edit-1", assigneeAgentId: "agent-cleo", message: "Reframe to 9:16." },
      { actorUserId: "user-7" },
    );
    // A vi.fn with no typed signature: the wake's options are the third argument.
    const wakeOptions = (call: number) => (requestWakeup.mock.calls[call] as unknown[])[2];
    expect(wakeOptions(0)).toMatchObject({ actorUserId: "user-7" });
    await sendStudioAgentChat(ctx, "comp-1", { targetKind: "video_edit", targetId: "edit-1", message: "Add a whoosh." }, { actorUserId: "user-7" });
    expect(wakeOptions(1)).toMatchObject({ actorUserId: "user-7" });
  });
});
