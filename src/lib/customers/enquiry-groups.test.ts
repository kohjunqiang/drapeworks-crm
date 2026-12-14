import { describe, expect, it } from "vitest";

import type { EnquiryEvent, EnquiryJob } from "@/lib/leads/enquiries";
import { customerEnquiryGroups } from "./enquiry-groups";

// PM 4: a customer's quotes and orders grouped by enquiry, with each
// enquiry's outcome. Synthetic fixtures only.

const job = (id: string, cycle: number, over: Partial<EnquiryJob> = {}): EnquiryJob => ({
  id, displayId: `DW-2099-${id}`, cycle, stage: "quote", currentStatus: "quotation_sent", productLine: "curtain",
  consultantId: null, totalCents: 100_000, sentAt: null, validUntil: null, declinedReason: null,
  createdAt: "2026-03-01T02:00:00.000Z", ...over,
});
const event = (cycle: number, kind: string, toStage: string, changedAt: string, fromStage: string | null = null): EnquiryEvent => ({
  cycle, kind, to_stage: toStage, from_stage: fromStage, changed_at: changedAt, note: null,
});

describe("customerEnquiryGroups", () => {
  it("lists the current enquiry first, then earlier ones newest first, each with its outcome", () => {
    const groups = customerEnquiryGroups(
      [{ id: "lead-1", leadRef: "WA-0001", cycle: 3, funnelStage: "Decision Pending" }],
      new Map([["lead-1", [
        job("0001", 1, { stage: "order", currentStatus: "completed" }),
        job("0002", 2, { stage: "declined", declinedReason: "Competitor" }),
        job("0003", 3),
      ]]]),
      new Map([["lead-1", [
        event(1, "stage", "Won", "2026-03-10T02:00:00.000Z"),
        event(2, "reopened", "Won", "2026-06-01T02:00:00.000Z", "Won"),
        event(2, "stage", "Lost", "2026-07-01T02:00:00.000Z"),
        event(3, "reopened", "Lost", "2026-10-01T02:00:00.000Z", "Lost"),
      ]]]),
    );
    expect(groups.map((group) => [group.cycle, group.current, group.outcome, group.jobs.map((item) => item.id)])).toEqual([
      [3, true, "Decision Pending", ["0003"]],
      [2, false, "Lost", ["0002"]],
      [1, false, "Won", ["0001"]],
    ]);
  });

  it("gives a lead with one enquiry and no quotes a single empty current group", () => {
    expect(customerEnquiryGroups([{ id: "lead-2", leadRef: "WA-0002", cycle: 1, funnelStage: "Qualify Lead" }], new Map(), new Map()))
      .toEqual([{ leadId: "lead-2", leadRef: "WA-0002", cycle: 1, current: true, outcome: "Qualify Lead", from: null, to: null, jobs: [] }]);
  });
});
