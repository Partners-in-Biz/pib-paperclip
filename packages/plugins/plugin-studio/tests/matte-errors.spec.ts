import { describe, expect, it, vi } from "vitest";
import { StudioError } from "../src/errors.js";
import { classifyMatteError, MATTE_UNEXPECTED, MatteFailure } from "../src/video-edit/matte-jobs.js";

// PAR-15804: a DB error on a cut-out put "Failed query: INSERT INTO ... params: ..." in the editor's status line.
describe("classifyMatteError", () => {
  const SQL = "Failed query: INSERT INTO plugin_studio_x.assets (id, company_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING params: a,b";

  it("never returns raw DB text; it goes to the log", () => {
    const warn = vi.fn();
    const f = classifyMatteError(new Error(SQL), { warn });
    expect(f).toEqual({ code: "unexpected", message: MATTE_UNEXPECTED });
    expect(f.message).not.toMatch(/INSERT|params|plugin_studio/);
    expect(warn).toHaveBeenCalledWith("Studio cut-out failed unexpectedly", { error: expect.stringContaining("INSERT INTO") });
  });

  it("keeps the plain message of a known failure, without logging it", () => {
    const warn = vi.fn();
    expect(classifyMatteError(new MatteFailure("too_large", "Too big."), { warn })).toEqual({ code: "too_large", message: "Too big." });
    expect(classifyMatteError(new StudioError("Not yours.", "forbidden"), { warn })).toEqual({ code: "forbidden", message: "Not yours." });
    expect(warn).not.toHaveBeenCalled();
  });
});
