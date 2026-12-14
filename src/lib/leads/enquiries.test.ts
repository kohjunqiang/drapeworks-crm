import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildEarlierEnquiries, enquiryDateRange, type EnquiryEvent, type EnquiryJob } from "./enquiries";

// Phase 18 §B / UI 10: the lead page's "Earlier enquiries", newest first.

const event = (over: Partial<EnquiryEvent>): EnquiryEvent => ({
  cycle: 1, kind: "stage", from_stage: null, to_stage: "Qualify Lead", changed_at: "2026-03-01T02:00:00Z", note: null, ...over,
});
const job = (over: Partial<EnquiryJob>): EnquiryJob => ({
  id: "o1", displayId: "DW-2026-0001", cycle: 1, stage: "order", currentStatus: "deposit_received", productLine: "curtain",
  consultantId: "c1", totalCents: 100_000, sentAt: "2026-03-05", validUntil: "2026-03-12", declinedReason: null,
  createdAt: "2026-03-04T02:00:00Z", ...over,
});

describe("buildEarlierEnquiries", () => {
  it("lists enquiries before the current one, newest first, with how each ended", () => {
    const events = [
      event({ cycle: 1, to_stage: "Qualify Lead", changed_at: "2026-03-01T02:00:00Z" }),
      event({ cycle: 1, to_stage: "Won", from_stage: "Collect Deposit", changed_at: "2026-03-10T02:00:00Z" }),
      event({ cycle: 2, kind: "reopened", from_stage: "Won", to_stage: "Won", changed_at: "2026-06-01T02:00:00Z", note: "Source: Referral." }),
      event({ cycle: 2, to_stage: "Lost", from_stage: "Decision Pending", changed_at: "2026-07-01T02:00:00Z" }),
      event({ cycle: 3, kind: "reopened", from_stage: "Lost", to_stage: "Lost", changed_at: "2026-11-01T02:00:00Z", note: null }),
    ];
    const interactions = [{ id: "i1", cycle: 1, occurred_at: "2026-03-02T02:00:00Z" }, { id: "i2", cycle: 3, occurred_at: "2026-11-02T02:00:00Z" }];
    const result = buildEarlierEnquiries(3, events, interactions, [job({})]);
    expect(result.map((enquiry) => enquiry.cycle)).toEqual([2, 1]);
    expect(result[0]).toMatchObject({ ended: "Lost", note: "Reopened 2026-11-01", from: "2026-06-01", to: "2026-11-01", jobs: [], interactions: [] });
    expect(result[1]).toMatchObject({ ended: "Won", note: "Reopened 2026-06-01 — Source: Referral.", from: "2026-03-01", to: "2026-06-01" });
    expect(result[1].jobs.map((item) => item.displayId)).toEqual(["DW-2026-0001"]);
    expect(result[1].interactions.map((item) => item.id)).toEqual(["i1"]);
  });

  it("explains an enquiry that came from a merged lead", () => {
    const events = [event({ cycle: 1, kind: "merged", to_stage: "Lost", note: "Merged from lead MN-2 into this lead as enquiry 1." })];
    expect(buildEarlierEnquiries(2, events, [], [])).toEqual([
      { cycle: 1, from: null, to: null, ended: "Lost", note: "Merged from lead MN-2 into this lead as enquiry 1.", jobs: [], interactions: [] },
    ]);
  });

  it("is empty on a lead's first enquiry", () => {
    expect(buildEarlierEnquiries(1, [event({})], [], [])).toEqual([]);
  });

  it("formats a date range", () => {
    expect(enquiryDateRange("2026-03-01", "2026-06-01")).toBe("01 Mar – 01 Jun 2026");
    expect(enquiryDateRange(null, null)).toBe("No dates");
  });
});
