import { describe, expect, it } from "vitest";

import {
  buildConsultationEvent,
  buildInstallationEventSummary,
} from "./event";

const base = {
  customerName: "Test Customer",
  customerMobile: "+6580000000",
  development: "Test Residences",
  address: "1 Test Street #01-01",
  notes: "Day + night, 4 windows",
  quotes: ["DW-2026-0101 · Curtains · S$2,400.00 · sent, valid until 2026-12-20", "DW-2026-0102 · Mesh · S$360.00 · not sent yet"],
  leadRef: "WA-6580000000",
  leadId: "3f1c7e2a-0000-4000-8000-000000000001",
  scheduledAt: new Date("2026-08-25T02:30:00Z"), // 10:30 SGT
  durationMins: 90,
  appUrl: "https://crm.drapeworks.sg",
};

describe("buildConsultationEvent", () => {
  it("titles the event with customer and development", () => {
    expect(buildConsultationEvent(base).summary).toBe(
      "[Appointment] Test Customer (Test Residences)",
    );
  });

  it("omits the parenthetical when there is no development", () => {
    expect(
      buildConsultationEvent({ ...base, development: null }).summary,
    ).toBe("[Appointment] Test Customer");
  });

  it("puts the mobile, lead ref, notes and a deep link in the description", () => {
    const description = buildConsultationEvent(base).description;
    expect(description).toContain("Mobile: +6580000000");
    expect(description).toContain("Lead: WA-6580000000");
    expect(description).toContain("Day + night, 4 windows");
    // Phase 18 §E: the event lists the current enquiry's quotes.
    expect(description).toContain("Quotes:\nDW-2026-0101 · Curtains · S$2,400.00 · sent, valid until 2026-12-20\nDW-2026-0102 · Mesh · S$360.00 · not sent yet");
    expect(description).toContain(
      "https://crm.drapeworks.sg/leads/3f1c7e2a-0000-4000-8000-000000000001",
    );
  });

  it("ends the event duration_mins after it starts, in Singapore time", () => {
    const event = buildConsultationEvent(base);
    expect(event.start).toEqual({
      dateTime: "2026-08-25T02:30:00.000Z",
      timeZone: "Asia/Singapore",
    });
    expect(event.end).toEqual({
      dateTime: "2026-08-25T04:00:00.000Z",
      timeZone: "Asia/Singapore",
    });
  });

  it("never adds attendees — the customer must not be emailed by the CRM", () => {
    expect(buildConsultationEvent(base)).not.toHaveProperty("attendees");
  });

  it("survives a lead with no mobile, address or notes", () => {
    const event = buildConsultationEvent({
      ...base,
      customerMobile: null,
      address: null,
      notes: null,
      quotes: [],
    });
    expect(event.location).toBeUndefined();
    expect(event.description).not.toContain("Mobile:");
    expect(event.description).toContain("Lead: WA-6580000000");
  });
});

describe("buildInstallationEventSummary", () => {
  it("uses the primary PO reference and the installation prefix", () => {
    expect(buildInstallationEventSummary("10044", "Test Customer")).toBe(
      "[Installation] 10044 — Test Customer",
    );
  });
});
