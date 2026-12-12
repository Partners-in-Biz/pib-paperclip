import { describe, expect, it, vi } from "vitest";
import { insertIntoTaskComposer, subscribeTaskComposerInsert } from "./task-composer-insert";

describe("task-composer-insert", () => {
  it("delivers insertions only to the matching issue composer and cleans up on unsubscribe", () => {
    const first = vi.fn();
    const second = vi.fn();
    const unsubFirst = subscribeTaskComposerInsert("issue-1", first);
    const unsubSecond = subscribeTaskComposerInsert("issue-2", second);

    expect(insertIntoTaskComposer("issue-1", "[@asset:Hero](entity://partnersinbiz.studio/card-asset/a1) ")).toBe(true);
    expect(first).toHaveBeenCalledWith("[@asset:Hero](entity://partnersinbiz.studio/card-asset/a1) ");
    expect(second).not.toHaveBeenCalled();

    unsubFirst();
    expect(insertIntoTaskComposer("issue-1", "ignored")).toBe(false);
    expect(first).toHaveBeenCalledTimes(1);

    unsubSecond();
  });
});
