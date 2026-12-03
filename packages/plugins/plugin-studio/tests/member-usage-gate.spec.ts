/**
 * The owner-only gate on Spend by member (PAR-16280, AC5), proven on the real `Usage` component: for anyone but an owner the
 * section is absent and `member-usage` is never asked for; for an owner it is. Remove the `owner ?` gate in ui/index.tsx and
 * the first test fails. Server render does not run effects, so the proof is that the hook for the action is never reached.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const asked: string[] = [];
vi.mock("../src/ui/action.js", () => ({
  useStudioAction: (key: string) => {
    asked.push(key);
    return async () => null;
  },
  useAccessMe: () => async () => null,
}));
vi.mock("../src/ui/people.js", () => ({ loadDirectory: async () => new Map(), loadDirectoryChecked: async () => ({ names: new Map(), loaded: true }), parseDirectory: () => new Map(), makerLabel: () => "" }));

const { Usage } = await import("../src/ui/index.js");

const data = {
  period: "2026-12", companyUsed: 3, caps: [{ scopeKey: "company", monthlyCredits: 10 }], clientUsage: [], history: [], clients: [], agents: [], balance: null,
} as never;
const render = (me: unknown) => renderToStaticMarkup(createElement(Usage, { companyId: "c1", data, me: me as never, refresh: () => undefined }));

beforeEach(() => {
  asked.length = 0;
});

describe("Spend by member gate on the Usage tab (PAR-16280)", () => {
  it("not an owner, or no answer yet: no section, no member-usage", () => {
    for (const me of [null, { role: "admin", canGenerate: true, isOwner: false }, { role: "member", canGenerate: true, isOwner: false }, { role: "viewer", canGenerate: false, isOwner: false }]) {
      asked.length = 0;
      const html = render(me);
      expect(html, JSON.stringify(me)).not.toContain("Spend by member");
      expect(asked).not.toContain("member-usage");
      expect(html).toContain("Credits used"); // the rest of the tab still renders
    }
  });

  it("an owner gets the section and the action", () => {
    const html = render({ role: "owner", canGenerate: true, isOwner: true });
    expect(html).toContain("Spend by member");
    expect(asked).toContain("member-usage");
  });
});
