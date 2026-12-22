/** Calendar chip states and the Posts list filter (PAR-18001). */
import { describe, expect, it } from "vitest";
import { isNotScheduled } from "../src/readiness.js";
import { calendarState, handWaitLabel, postSegments } from "../src/ui/series.js";
import { timeLabel } from "../src/ui/time.js";

const NOW = Date.parse("2026-12-10T10:00:00Z");
const H = 3_600_000;
const at = (h: number) => new Date(NOW + h * H).toISOString();

describe("calendarState", () => {
  it("only a scheduled post carries the Scheduled badge and is solid", () => {
    expect(calendarState({ status: "scheduled", scheduledAt: at(5), destinations: [{}] }, NOW)).toMatchObject({ proposal: false, badge: "Scheduled", label: "scheduled" });
    expect(calendarState({ status: "published", scheduledAt: at(-5) }, NOW)).toMatchObject({ proposal: false, badge: null });
    expect(calendarState({ status: "failed", scheduledAt: at(-5) }, NOW)).toMatchObject({ proposal: false, badge: null });
  });

  it("every not-scheduled status says Not scheduled and names the first step", () => {
    expect(calendarState({ status: "draft", scheduledAt: at(5), destinations: [{}] }, NOW)).toMatchObject({ proposal: true, badge: null, tone: "neutral", label: "Not scheduled: send for review" });
    expect(calendarState({ status: "draft", scheduledAt: at(5), destinations: [] }, NOW).label).toBe("Not scheduled: add a destination");
    expect(calendarState({ status: "review", scheduledAt: at(5), destinations: [{}] }, NOW).label).toBe("Not scheduled: waiting for approval");
    expect(calendarState({ status: "approved", scheduledAt: at(5), destinations: [{}] }, NOW).label).toBe("Not scheduled: needs a schedule");
  });

  it("a passed proposal stays red and says missed", () => {
    for (const status of ["draft", "review", "approved"]) {
      const s = calendarState({ status, scheduledAt: at(-1) }, NOW);
      expect(s).toMatchObject({ proposal: true, tone: "bad", badge: null });
      expect(s.label).toMatch(/^missed:/);
    }
  });
});

describe("a post with no destination (PAR-22500)", () => {
  const post = { status: "scheduled", scheduledAt: at(5), publishedAt: null, updatedAt: null, destinations: [] };

  it("never shows as scheduled, on the calendar, in the list or in the overview", () => {
    expect(calendarState(post, NOW)).toMatchObject({ proposal: true, badge: null, label: "Not scheduled: add a destination" });
    expect(calendarState({ ...post, scheduledAt: at(-1) }, NOW)).toMatchObject({ tone: "bad", label: "Not scheduled: add a destination" });
    expect(isNotScheduled(post)).toBe(true);
    expect(isNotScheduled({ ...post, destinations: [{}] })).toBe(false);
    expect(timeLabel(post)).toMatch(/^Proposed /);
    expect(postSegments([post])).toMatchObject([{ label: "Not scheduled: add a destination", value: 1 }]);
  });
});

describe("a copy that waits to be posted by hand (PAR-22393)", () => {
  const li = { status: "awaiting_manual", platform: "linkedin", accountName: "Acme" };
  const tt = { status: "awaiting_manual", platform: "tiktok", accountName: "acme" };
  const post = { status: "publishing", scheduledAt: at(-1), destinations: [{ status: "published", platform: "facebook" }, li] };

  it("says what it waits for, not publishing", () => {
    expect(calendarState(post, NOW)).toMatchObject({ label: "Waiting for hand post: LinkedIn", proposal: false, badge: null, tone: "warn" });
    expect(handWaitLabel({ destinations: [li, tt, li] })).toBe("Waiting for hand post: LinkedIn, TikTok");
  });

  it("a post in flight with no waiting copy still says publishing", () => {
    for (const status of ["publishing", "pending", "skipped"]) {
      const inFlight = { ...post, destinations: [{ status, platform: "linkedin" }] };
      expect(calendarState(inFlight, NOW).label).toBe("publishing");
      expect(handWaitLabel(inFlight)).toBeNull();
    }
  });
});
