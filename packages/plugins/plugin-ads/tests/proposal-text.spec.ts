import { describe, expect, it } from "vitest";
import type { ProposalRow } from "../src/db.js";
import { numberLines } from "../src/proposal-text.js";

const media = (payload: Record<string, unknown>) => numberLines({ kind: "create_ad_creative", payload } as unknown as ProposalRow, "ZAR").filter((line) => line.startsWith("Media:"));

describe("the Media line a person approves for a creative (PAR-22505)", () => {
  it("names the image of an image creative", () => {
    expect(media({ imageHash: "img-1", videoId: null })).toEqual(["Media: image img-1"]);
  });

  it("names the video and its thumbnail, never only the thumbnail as an image", () => {
    expect(media({ imageHash: "thumb-1", videoId: "vid-1" })).toEqual(["Media: video vid-1, thumbnail image thumb-1"]);
  });
});
