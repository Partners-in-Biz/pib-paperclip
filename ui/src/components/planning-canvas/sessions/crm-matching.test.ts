import { describe, expect, it } from "vitest";
import {
  buildSessionCrmActivityBody,
  extractEmailDomain,
  isBusinessEmailDomain,
  matchGuestToCrm,
  suggestCompanyNameFromDomain,
} from "./crm-matching";

describe("CRM guest matching", () => {
  const companies = [
    { id: "co-1", name: "Acme Corp", domain: "https://www.acme.co.za/" },
    { id: "co-2", name: "Beta Studio", domain: "betastudio.io" },
  ];
  const contacts = [
    { id: "ct-1", name: "Sarah Chen", emails: ["Sarah@Acme.co.za"] },
    { id: "ct-2", name: "Alex Personal", emails: ["alex@gmail.com"] },
  ];
  const links = [{ contactId: "ct-1", accountId: "co-1" }];

  it("matches contact by exact case-insensitive email and company via link or domain", () => {
    const res = matchGuestToCrm("sarah@acme.co.za", contacts, companies, links);
    expect(res.suggestedContact?.id).toBe("ct-1");
    expect(res.suggestedCompany?.id).toBe("co-1");
    expect(res.businessDomain).toBe("acme.co.za");
  });

  it("matches company by business domain even for an unknown contact", () => {
    const res = matchGuestToCrm("newperson@betastudio.io", contacts, companies, links);
    expect(res.suggestedContact).toBeNull();
    expect(res.suggestedCompany?.id).toBe("co-2");
    expect(res.businessDomain).toBe("betastudio.io");
  });

  it("excludes free consumer webmail domains from business domain suggestions", () => {
    expect(isBusinessEmailDomain(extractEmailDomain("client@gmail.com"))).toBe(false);
    expect(isBusinessEmailDomain(extractEmailDomain("client@outlook.com"))).toBe(false);
    expect(isBusinessEmailDomain(extractEmailDomain("client@northstar-labs.com"))).toBe(true);
    expect(suggestCompanyNameFromDomain("northstar-labs.com")).toBe("Northstar Labs");
  });

  it("formats CRM meeting activity body with session and recording links", () => {
    const body = buildSessionCrmActivityBody({
      boardTitle: "Growth Partner Plan",
      origin: "https://paperclip.partnersinbiz.online",
      session: {
        id: "s1",
        companyId: "c1",
        boardId: "b1",
        title: "Q2 Planning Call",
        status: "ended",
        startedByUserId: "u1",
        inviteLinkId: "il1",
        startedAt: "2026-12-11T06:00:00.000Z",
        endedAt: "2026-12-11T06:45:00.000Z",
        summary: "Aligned on roadmap",
        createdAt: "2026-12-11T06:00:00.000Z",
        updatedAt: "2026-12-11T06:45:00.000Z",
        attendees: [
          {
            id: "a1",
            companyId: "c1",
            sessionId: "s1",
            boardId: "b1",
            kind: "guest",
            userId: null,
            guestName: "Sarah Chen",
            guestEmail: "sarah@acme.co.za",
            inviteLinkId: "il1",
            joinedAt: "2026-12-11T06:01:00.000Z",
            lastSeenAt: "2026-12-11T06:44:00.000Z",
            leftAt: "2026-12-11T06:45:00.000Z",
            crmContactId: null,
            crmContactName: null,
            crmCompanyId: null,
            crmCompanyName: null,
            crmActivityId: null,
            crmLinkedAt: null,
            crmLinkedByUserId: null,
          },
        ],
        recordings: [
          {
            id: "r1",
            companyId: "c1",
            sessionId: "s1",
            boardId: "b1",
            assetId: "asset-1",
            contentPath: "/api/assets/asset-1/content",
            title: "Growth Partner Plan recording",
            mimeType: "video/webm",
            byteSize: 12_345_678,
            durationMs: 125_000,
            recordedByUserId: "u1",
            createdAt: "2026-12-11T06:45:00.000Z",
          },
        ],
      },
      guest: {
        id: "a1",
        companyId: "c1",
        sessionId: "s1",
        boardId: "b1",
        kind: "guest",
        userId: null,
        guestName: "Sarah Chen",
        guestEmail: "sarah@acme.co.za",
        inviteLinkId: "il1",
        joinedAt: "2026-12-11T06:01:00.000Z",
        lastSeenAt: "2026-12-11T06:44:00.000Z",
        leftAt: "2026-12-11T06:45:00.000Z",
        crmContactId: null,
        crmContactName: null,
        crmCompanyId: null,
        crmCompanyName: null,
        crmActivityId: null,
        crmLinkedAt: null,
        crmLinkedByUserId: null,
      },
    });
    expect(body).toContain("Q2 Planning Call");
    expect(body).toContain("Growth Partner Plan");
    expect(body).toContain("Sarah Chen");
    expect(body).toContain("https://paperclip.partnersinbiz.online/api/assets/asset-1/content");
  });
});
