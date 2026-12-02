import { describe, expect, it } from "vitest";
import { resolveView, sectionsFor, tabsFor } from "../src/ui/views.js";

describe("Billing UI tabs and sections under scoped employee permissions", () => {
  it("shows all tabs and sections for an unrestricted owner/admin", () => {
    expect(tabsFor(false, null)).toEqual(["overview", "invoices", "quotes", "recurring", "costs", "time"]);
    expect(sectionsFor("overview", false, null).map((s) => s.view)).toEqual(["overview", "reports", "preferences"]);
    expect(sectionsFor("invoices", false, null).map((s) => s.view)).toEqual(["invoices", "payments", "credit-notes", "reminders"]);
  });

  it("hides Costs, Reports, Preferences, Reminders, Recurring, and Time for a Client manager", () => {
    const clientManagerPerms = new Set([
      "billing.invoices:view",
      "billing.invoices:create",
      "billing.invoices:edit",
      "billing.invoices:delete",
      "billing.invoices:export",
      "billing.invoices:approve",
      "billing.quotes:view",
      "billing.quotes:create",
      "billing.quotes:edit",
      "billing.quotes:delete",
      "billing.quotes:approve",
    ]);
    expect(tabsFor(true, clientManagerPerms)).toEqual(["overview", "invoices", "quotes"]);
    expect(sectionsFor("overview", true, clientManagerPerms).map((s) => s.view)).toEqual(["overview"]);
    expect(sectionsFor("invoices", true, clientManagerPerms).map((s) => s.view)).toEqual(["invoices", "payments", "credit-notes"]);
    // Direct deep links to hidden tabs/sections fall back cleanly to an allowed view.
    expect(resolveView("bills", true, clientManagerPerms)).toEqual({ tab: "overview", section: "overview" });
    expect(resolveView("reports", true, clientManagerPerms)).toEqual({ tab: "overview", section: "overview" });
    expect(resolveView("reminders", true, clientManagerPerms)).toEqual({ tab: "invoices", section: "invoices" });
    expect(resolveView("time", true, clientManagerPerms)).toEqual({ tab: "overview", section: "overview" });
    expect(resolveView("retainers", true, clientManagerPerms)).toEqual({ tab: "overview", section: "overview" });
  });

  it("includes Time and Recurring when a limited member explicitly holds billing.time:view and billing.plans:view", () => {
    const perms = new Set(["billing.invoices:view", "billing.quotes:view", "billing.time:view", "billing.plans:view"]);
    expect(tabsFor(true, perms)).toEqual(["overview", "invoices", "quotes", "recurring", "time"]);
  });
});
