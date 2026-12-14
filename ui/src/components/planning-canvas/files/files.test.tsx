// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { planningCanvasFilesApi } from "@/api/planning-canvas-files";
import { BOARD_FULL_MESSAGE, FILE_SIZE_MESSAGE, FILE_TYPE_MESSAGE, checkBoardFile, uploadErrorMessage } from "./file-rules";
import { FileUploadButton } from "./FileUploadButton";
import { useBoardFileUpload, type BoardFileUploadResult } from "./useBoardFileUpload";

const file = (name: string, type: string, size = 10) => ({ name, type, size }) as File;

describe("board file refusals", () => {
  it("refuses a wrong type and an oversized file with their own messages", () => {
    expect(checkBoardFile(file("a.svg", "image/svg+xml"))).toBe(FILE_TYPE_MESSAGE);
    expect(checkBoardFile(file("a.exe", ""))).toBe(FILE_TYPE_MESSAGE);
    expect(checkBoardFile(file("a.png", "image/png", 10 * 1024 * 1024 + 1))).toBe(FILE_SIZE_MESSAGE);
    expect(checkBoardFile(file("a.csv", ""))).toBeNull();
    expect(checkBoardFile(file("a.gif", "image/gif"))).toBeNull();
  });

  it("maps server refusals, board full included", () => {
    expect(uploadErrorMessage(new ApiError("x", 413, {}))).toBe(FILE_SIZE_MESSAGE);
    expect(uploadErrorMessage(new ApiError("x", 422, {}))).toBe(FILE_TYPE_MESSAGE);
    expect(uploadErrorMessage(new ApiError("x", 409, { details: { code: "canvas_board_storage_full" } }))).toBe(BOARD_FULL_MESSAGE);
    expect(uploadErrorMessage(new Error("boom"))).toContain("could not be uploaded");
  });
});

function runHook(canEdit: boolean) {
  let out!: ReturnType<typeof useBoardFileUpload>;
  function Probe() {
    out = useBoardFileUpload("co", "b1", canEdit);
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<Probe />));
  return { upload: (f: File): Promise<BoardFileUploadResult> => out.uploadFile(f), done: () => act(() => root.unmount()) };
}

describe("useBoardFileUpload", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uploads and returns the asset; sends nothing without edit access or for a refused file", async () => {
    const spy = vi.spyOn(planningCanvasFilesApi, "upload").mockResolvedValue({ assetId: "a", name: "a.png", mime: "image/png", size: 1, contentPath: "/p" });
    const edit = runHook(true);
    expect((await edit.upload(file("a.png", "image/png"))).ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const refused = await edit.upload(file("a.svg", "image/svg+xml"));
    expect(refused).toMatchObject({ ok: false, message: FILE_TYPE_MESSAGE });
    edit.done();
    const view = runHook(false);
    expect((await view.upload(file("a.png", "image/png"))).ok).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    view.done();
  });
});

describe("FileUploadButton", () => {
  function mount(memberAccess: "edit" | "comment" | "view") {
    const host = document.createElement("div");
    const root = createRoot(host);
    const c = { activeBoard: { scope: "company", memberAccess }, uploadFiles: vi.fn(), filesUploading: false } as never;
    act(() => root.render(<FileUploadButton c={c} />));
    return { host, done: () => act(() => root.unmount()) };
  }
  it("is drawn for edit and absent for comment and view", () => {
    const e = mount("edit");
    expect(e.host.querySelector('[aria-label="Upload file"]')).not.toBeNull();
    e.done();
    for (const level of ["comment", "view"] as const) {
      const m = mount(level);
      expect(m.host.querySelector("button,input")).toBeNull();
      m.done();
    }
  });
});
