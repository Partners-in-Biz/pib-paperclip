import { describe, expect, it } from "vitest";
import { syncTemplates, type TwilioClient } from "../src/templates.js";
import { validateParams } from "./helpers/sql-guard.js";

// The host binds an array param as a list of params, so ANY($n::text[]) fails live.
describe("syncTemplates SQL params", () => {
  it("sends the vanished sid list as JSON, scalar params only", async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      namespace: "ns",
      query: async (sql: string, params: unknown[] = []) => {
        validateParams(sql, params);
        if (/FROM ns\.tel_templates/.test(sql))
          return [{ id: "r1", twilio_content_sid: "gone1", name: "n", language: "en", body_preview: "b", approved: true }];
        return [];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        validateParams(sql, params);
        executed.push({ sql, params });
        return { rowCount: 1 };
      },
    } as any;
    const client: Pick<TwilioClient, "listContentTemplates" | "getApprovalStatus"> = {
      listContentTemplates: async () => ({ ok: true, value: [] }),
      getApprovalStatus: async () => ({ ok: true, value: "pending" as any }),
    };
    await syncTemplates({ db, namespace: "ns", client: client as any, companyId: "c1", agentId: "a1" });
    const upd = executed.find((e) => /approved = false/.test(e.sql));
    expect(upd).toBeDefined();
    expect(upd!.sql).toContain("jsonb_array_elements_text($2::jsonb)");
    expect(upd!.params[1]).toBe(JSON.stringify(["gone1"]));
  });
});
