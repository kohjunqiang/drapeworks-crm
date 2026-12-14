import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ db: {} }));

import { defaultSurvivingEnquiry, linkAllowed, type MergeEnquiry, type MergePlan } from "./merge";
import { lockedSurvivorLeadId } from "./merge-survivor";

// Phase 18 §A / PM B3: merging two customers merges their live leads into
// enquiries of one lead. A consultant's Link is refused when both leads are
// open or both have a scheduled appointment ("Ask an admin to merge").

const enquiry = (over: Partial<MergeEnquiry>): MergeEnquiry => ({
  customerId: "a", leadId: "la", leadRef: "MN-A", funnelStage: "Lost", cycle: 1, open: false,
  hasScheduledAppointment: false, liveQuoteDisplayIds: [], ...over,
});
const plan = (enquiries: MergeEnquiry[], over: Partial<MergePlan> = {}): MergePlan => ({
  aId: "a", bId: "b", survivorId: "a", loserId: "b", survivorName: "Synthetic A", loserName: "Synthetic B",
  survivorMobile: null, loserMobile: null, survivorZohoContactId: null, loserZohoContactId: null,
  survivorJobCount: 0, loserJobCount: 0, survivorHasOpenLead: false, loserHasOpenLead: false,
  leadIds: [], leadRefs: [], orderIds: [], orderDisplayIds: [], appointmentIds: [], appointmentCount: 0,
  enquiries, defaultSurvivorLeadId: enquiries[0]?.leadId ?? null, refusal: null, fingerprint: "f", ...over,
});

describe("linkAllowed with enquiries", () => {
  it("allows a consultant to link when at most one lead is open", () => {
    expect(linkAllowed(plan([enquiry({ open: true }), enquiry({ customerId: "b", leadId: "lb" })]))).toBe(true);
  });

  it("refuses when both leads are open", () => {
    expect(linkAllowed(plan([enquiry({ open: true }), enquiry({ customerId: "b", leadId: "lb", open: true })]))).toBe(false);
  });

  it("refuses when both leads have a scheduled appointment", () => {
    expect(linkAllowed(plan([
      enquiry({ hasScheduledAppointment: true }),
      enquiry({ customerId: "b", leadId: "lb", hasScheduledAppointment: true }),
    ]))).toBe(false);
  });

  it("refuses whenever the plan itself is refused", () => {
    expect(linkAllowed(plan([], { refusal: "Both customers' leads have a scheduled appointment." }))).toBe(false);
  });
});

describe("defaultSurvivingEnquiry (repair step 3 rule)", () => {
  const lead = (id: string, customer_id: string, lead_status: string, created: string, contact: string | null) => ({
    id, customer_id, lead_status, created_at: new Date(created), last_contact_at: contact ? new Date(contact) : null,
  });

  it("keeps the only open lead", () => {
    expect(defaultSurvivingEnquiry([lead("la", "a", "Closed – Lost", "2026-01-01", null), lead("lb", "b", "Active", "2025-01-01", null)], "a")).toBe("lb");
  });

  it("keeps the latest contact when both are open, then the surviving customer's lead", () => {
    expect(defaultSurvivingEnquiry([lead("la", "a", "Active", "2026-01-01", "2026-02-01"), lead("lb", "b", "Unresponsive", "2026-01-01", "2026-03-01")], "a")).toBe("lb");
    expect(defaultSurvivingEnquiry([lead("la", "a", "Active", "2026-01-01", "2026-02-01"), lead("lb", "b", "Active", "2026-01-01", "2026-02-01")], "b")).toBe("lb");
  });

  it("keeps the latest created when none is open", () => {
    expect(defaultSurvivingEnquiry([lead("la", "a", "Closed – Won", "2026-01-01", null), lead("lb", "b", "Closed – Lost", "2026-05-01", null)], "a")).toBe("lb");
    expect(defaultSurvivingEnquiry([], "a")).toBeNull();
  });
});

describe("lockedSurvivorLeadId (spec 21b)", () => {
  it("locks the survivor to the only open enquiry", () => {
    expect(lockedSurvivorLeadId([{ leadId: "la", open: false }, { leadId: "lb", open: true }])).toBe("lb");
  });

  it("leaves the choice to the admin when both or neither are open", () => {
    expect(lockedSurvivorLeadId([{ leadId: "la", open: true }, { leadId: "lb", open: true }])).toBeNull();
    expect(lockedSurvivorLeadId([{ leadId: "la", open: false }, { leadId: "lb", open: false }])).toBeNull();
    expect(lockedSurvivorLeadId([{ leadId: "la", open: true }])).toBeNull();
  });
});
