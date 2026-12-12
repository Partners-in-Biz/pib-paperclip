import { describe, expect, it } from "vitest";
import type { PlanningCanvasItem } from "@paperclipai/shared";
import { parseGuestNodes } from "@/components/planning-canvas/guest/GuestBoardView";
import { parseServerMessage } from "@/components/planning-canvas/realtime/realtime-protocol";
import { formatRecordingDuration } from "./useCanvasRecorder";
import { isPolitePeer } from "./useCanvasVoice";

describe("Canvas voice, recorder, and guest helpers", () => {
  it("resolves WebRTC glare deterministically and asymmetrically", () => {
    expect(isPolitePeer("client-a", "client-b")).toBe(true);
    expect(isPolitePeer("client-b", "client-a")).toBe(false);
  });

  it("formats recording durations as MM:SS", () => {
    expect(formatRecordingDuration(0)).toBe("00:00");
    expect(formatRecordingDuration(65_400)).toBe("01:05");
    expect(formatRecordingDuration(3_661_000)).toBe("61:01");
  });

  it("parses voice.signal and guest actor presence frames", () => {
    const signal = parseServerMessage(
      JSON.stringify({ type: "voice.signal", fromClientId: "peer-1", kind: "offer", payload: { type: "offer", sdp: "v=0" } }),
    );
    expect(signal).toMatchObject({ type: "voice.signal", fromClientId: "peer-1", kind: "offer" });

    const guestPresence = parseServerMessage(
      JSON.stringify({
        type: "presence.update",
        clientId: "guest-sock-1",
        actor: { type: "guest", id: "att-1", label: "Jane Client" },
        cursor: { x: 10, y: 20 },
        selection: [],
        viewport: null,
        voice: { joined: true, muted: false, speaking: true },
      }),
    );
    expect(guestPresence).toMatchObject({
      type: "presence.update",
      actor: { type: "guest", id: "att-1", label: "Jane Client" },
      voice: { joined: true, muted: false, speaking: true },
    });
  });

  it("marks redacted items as private in GuestBoardView", () => {
    const items: PlanningCanvasItem[] = [
      {
        key: "n1",
        itemType: "node",
        kind: "sticky",
        data: { kind: "sticky", x: 10, y: 20, width: 200, height: 120, zIndex: 1, color: "amber", title: "Public", content: "Hello" } as unknown as PlanningCanvasItem["data"],
        zIndex: 1,
        version: 1,
        fieldVersions: {},
        revision: 1,
        deletedAt: null,
        deletedWithKey: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        updatedByAgentId: null,
        updatedByUserId: null,
      },
      {
        key: "n2",
        itemType: "node",
        kind: "issue",
        data: { kind: "issue", x: 50, y: 60, width: 240, height: 100, zIndex: 2, title: "", content: "", data: { redacted: true } } as unknown as PlanningCanvasItem["data"],
        zIndex: 2,
        version: 1,
        fieldVersions: {},
        revision: 1,
        deletedAt: null,
        deletedWithKey: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        updatedByAgentId: null,
        updatedByUserId: null,
      },
    ];
    const parsed = parseGuestNodes(items);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ key: "n1", redacted: false, title: "Public" });
    expect(parsed[1]).toMatchObject({ key: "n2", redacted: true });
  });
});
