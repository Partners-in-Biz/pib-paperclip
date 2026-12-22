/** validate-post warns (never blocks) on destinations; a failed read says so (PAR-17962, T4). */
import { describe, expect, it } from "vitest";
import { INSTAGRAM_LINK_WARNING, validatePostRow } from "../src/validate.js";
import { SOCIAL_CONTENT_BODY } from "../src/skills.js";
import type { AccountRow, PostRow } from "../src/db.js";
import { fakeCtx } from "./helpers.js";

const acct = (id: string, extra: Partial<AccountRow> = {}) =>
  ({ id, company_id: "co", platform: "linkedin", scope: "org", status: "connected", display_name: `Acc ${id}`, client_kind: null, client_ref: null, client_name: null, meta: {}, token_enc: "v1.x", ...extra }) as AccountRow;
const post = { id: "p1", company_id: "co", body: "Launch day", overrides: {}, media: [], status: "draft", scope: "org", client_kind: null, client_ref: null, client_name: null } as unknown as PostRow;

function run(accounts: AccountRow[], defaults: string[] | null, opts: { stateThrows?: boolean; post?: Partial<PostRow> } = {}) {
  const ctx = fakeCtx(
    { state: { get: async () => { if (opts.stateThrows) throw new Error("state down"); return defaults ? { accountIds: defaults, setBy: "u", setAt: "x" } : null; } } },
    {
      queryResult: (sql, params) => {
        if (sql.includes("FROM") && sql.includes("destinations") && sql.includes("post_id = $1")) return accounts.map((a, i) => ({ id: `d${i}`, post_id: "p1", account_id: a.id, status: "pending", attempts: 0 }));
        if (sql.includes("id = ANY")) return accounts.filter((a) => (JSON.parse(String(params[1])) as string[]).includes(a.id));
        if (sql.includes("id = $1") && sql.includes("accounts")) return accounts.filter((a) => a.id === params[0]);
        return [];
      },
    },
  );
  return validatePostRow(ctx, "co", { ...post, ...opts.post });
}

describe("validate-post destination warnings", () => {
  it("launch-post case: two warnings, ok unchanged", async () => {
    const r = await run([acct("a1"), acct("a2"), acct("p1", { scope: "personal" })], ["a1"]);
    expect(r.warnings).toHaveLength(3);
    expect(r.problems.join(" ")).not.toMatch(/default accounts/);
  });
  it("no set saved: only the personal warning", async () => {
    const r = await run([acct("a1"), acct("p1", { scope: "personal" })], null);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("personal account");
  });
  it("a read that throws gives one 'could not be checked' warning", async () => {
    const r = await run([acct("a1")], ["a1"], { stateThrows: true });
    expect(r.warnings).toEqual(["Destination defaults could not be checked"]);
  });
  it("a clean post has no warnings", async () => {
    expect((await run([acct("a1")], ["a1"])).warnings).toEqual([]);
  });
});

describe("validate-post raw link in the Instagram caption (PAR-22664)", () => {
  const ig = () => acct("i1", { platform: "instagram" });
  const link = "Try it: https://partnersinbiz.online/tools/calculator?utm_source=social";
  const warned = async (body: string, overrides: PostRow["overrides"] = {}, accounts = [ig()]) =>
    (await run(accounts, null, { post: { body, overrides } })).warnings.filter((w) => w === INSTAGRAM_LINK_WARNING);

  it("warns on a raw URL in the body Instagram publishes", async () => {
    expect(await warned(link)).toHaveLength(1);
    expect(await warned("See www.example.org today")).toHaveLength(1);
    expect(await warned("See partnersinbiz.online/book-a-call")).toHaveLength(1);
  });
  it("warns on a short link or another common domain with a path", async () => {
    for (const url of ["wa.me/27821234567", "bit.ly/3abcd", "youtu.be/dQw4w9WgXcQ", "example.co.uk/page", "lnkd.in/abc", "forms.gle/abc", "linktr.ee/pib", "velox.ai/play"]) {
      expect(await warned(`Go to ${url} now`), url).toHaveLength(1);
    }
  });
  it("is quiet for slashes and dots that are not links", async () => {
    expect(await warned("Email and/or call, 24/7. We use Node.js/React. Write to team@example.co.uk.")).toEqual([]);
  });
  it("warns on a raw URL in the Instagram override", async () => {
    expect(await warned("Clean body", { instagram: { text: link } })).toHaveLength(1);
  });
  it("is quiet when the override replaces the link, or nothing goes to Instagram", async () => {
    expect(await warned(link, { instagram: { text: "Try it. Link in bio." } })).toEqual([]);
    expect(await warned(link, {}, [acct("a1")])).toEqual([]);
    expect(await warned("Mail hello@partnersinbiz.online. Link in bio.")).toEqual([]);
  });
});

describe("the skill", () => {
  it("the skill tells the agent to schedule campaign posts at least 72 h ahead", () => {
    expect(SOCIAL_CONTENT_BODY).toContain("at least 72 h");
  });
});
