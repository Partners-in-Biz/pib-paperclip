import type { PlanningCanvasFileData } from "@paperclipai/shared";
import { api } from "./client";

/** The upload answer: a `file` node's `data` (ids and facts, never a URL) plus where to read the content. */
export type PlanningCanvasUploadedFile = Pick<PlanningCanvasFileData, "assetId" | "name" | "mime" | "size"> & {
  contentPath: string;
};

/** Board files (PAR-19767). The server checks edit access, the type list, 10 MB a file and 200 MB a board. */
export const planningCanvasFilesApi = {
  upload: async (companyId: string, boardId: string, file: File) => {
    // Read the bytes first so the body does not depend on a transient File (see `assetsApi.uploadImage`).
    const buffer = await file.arrayBuffer();
    const form = new FormData();
    form.append("file", new File([buffer], file.name, { type: file.type }));
    return api.postForm<PlanningCanvasUploadedFile>(
      `/companies/${encodeURIComponent(companyId)}/planning-canvases/${encodeURIComponent(boardId)}/files`,
      form,
    );
  },
};
