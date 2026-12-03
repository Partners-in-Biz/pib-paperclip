import { describe, expect, it } from "vitest";
import { scopedCompanyIssuesToWaiting, type IssueLite } from "../src/merge.js";

describe("scopedCompanyIssuesToWaiting", () => {
  it("filters to open statuses, excludes already-shown desk issues, and sorts by urgency then recency", () => {
    const issues: IssueLite[] = [
      { id: "i-done", identifier: "PAR-1", title: "Done task", status: "done", projectName: "Talent Hub · Website", updatedAt: "2026-12-03T08:00:00Z" },
      { id: "i-desk", identifier: "PAR-2", title: "Assigned to me", status: "blocked", projectName: "Talent Hub · Website", updatedAt: "2026-12-03T08:00:00Z" },
      { id: "i-todo-old", identifier: "PAR-3", title: "Old todo", status: "todo", projectName: "Saaiman Stays · Website", updatedAt: "2026-12-01T08:00:00Z" },
      { id: "i-prog", identifier: "PAR-4", title: "In progress work", status: "in_progress", projectName: "Tvisha Aesthetics · Website", updatedAt: "2026-12-02T10:00:00Z" },
      { id: "i-blocked", identifier: "PAR-5", title: "Blocked deployment", status: "blocked", projectName: "Elemental Sustainability · Website", updatedAt: "2026-12-02T09:00:00Z" },
      { id: "i-review", identifier: "PAR-6", title: "Review homepage", status: "in_review", projectName: "Saaiman & Saaiman · Website", updatedAt: "2026-12-03T07:00:00Z" },
    ];

    const items = scopedCompanyIssuesToWaiting(issues, ["i-desk"]);
    expect(items.map((w) => w.issueId)).toEqual(["i-blocked", "i-review", "i-prog", "i-todo-old"]);
    expect(items[0]).toMatchObject({
      key: "company-issue:i-blocked",
      title: "PAR-5 Blocked deployment",
      why: "Elemental Sustainability · Website · Blocked",
      href: "/issues/PAR-5",
      sourceTitle: "Elemental Sustainability · Website",
    });
    expect(items[1]).toMatchObject({
      key: "company-issue:i-review",
      why: "Saaiman & Saaiman · Website · In review",
    });
  });
});
