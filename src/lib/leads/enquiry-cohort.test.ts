import { describe, expect, it } from "vitest";
import { resolveEnquiryCohort, type EnquiryCohortInput, type EnquiryCohortLiveLead, type EnquiryCohortMergedLead, type EnquiryCohortMarker } from "./enquiry-cohort";

const liveLead = (overrides: Partial<EnquiryCohortLiveLead> = {}): EnquiryCohortLiveLead => ({
  id: "lead",
  cycle: 1,
  first_initiated_at: "2026-09-05T09:00:00+08:00",
  funnel_stage: "Qualify Lead",
  lead_status: "Active",
  ...overrides,
});

const mergedLead = (overrides: Partial<EnquiryCohortMergedLead> = {}): EnquiryCohortMergedLead => ({
  id: "loser",
  merged_into_lead_id: "lead",
  merged_at: "2026-12-14T10:00:00+08:00",
  created_at: "2026-11-02T09:00:00+08:00",
  cycle: 1,
  first_initiated_at: "2026-11-02T09:00:00+08:00",
  ...overrides,
});

const marker = (overrides: Partial<EnquiryCohortMarker> = {}): EnquiryCohortMarker => ({
  lead_id: "lead",
  cycle: 1,
  kind: "merged",
  from_stage: "Lost",
  changed_at: "2026-12-14T10:00:00+08:00",
  ...overrides,
});

const cohort = (overrides: Partial<EnquiryCohortInput>): EnquiryCohortInput => ({
  liveLeads: [],
  mergedLeads: [],
  markers: [],
  activityCycles: [],
  jobCycles: [],
  latestStageEvents: [],
  ...overrides,
});

describe("resolveEnquiryCohort", () => {
  it("dates a reopened returning-customer enquiry separately and keeps the first enquiry won", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2, funnel_stage: "Send Quotation" })],
      markers: [marker({ kind: "reopened", cycle: 2, from_stage: "Won", changed_at: "2026-12-03T11:00:00+08:00" })],
      activityCycles: [{ lead_id: "lead", cycle: 2 }],
      jobCycles: [{ lead_id: "lead", cycle: 2, earliest_created_at: "2026-11-01T09:00:00+08:00", has_order_stage: false }],
    }));
    expect(result).toEqual([
      { leadId: "lead", cycle: 1, startedAt: new Date("2026-09-05T09:00:00+08:00"), basis: "initiated", won: true },
      { leadId: "lead", cycle: 2, startedAt: new Date("2026-12-03T11:00:00+08:00"), basis: "reopened", won: false },
    ]);
  });

  it("uses a merged loser's initiation date for its block and the survivor's date for its own block", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ id: "survivor", cycle: 2, first_initiated_at: "2026-11-25T09:00:00+08:00" })],
      mergedLeads: [mergedLead({ id: "x", merged_into_lead_id: "survivor", first_initiated_at: "2026-11-02T09:00:00+08:00" })],
      markers: [marker({ lead_id: "survivor", cycle: 1, changed_at: "2026-12-14T10:00:00+08:00" })],
    }));
    expect(result.map(enquiry => [enquiry.cycle, enquiry.startedAt.toISOString(), enquiry.basis])).toEqual([
      [1, new Date("2026-11-02T09:00:00+08:00").toISOString(), "initiated"],
      [2, new Date("2026-11-25T09:00:00+08:00").toISOString(), "initiated"],
    ]);
  });

  it("follows merge chains so each intermediate owner's initiation date still dates its block", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ id: "t", cycle: 3, first_initiated_at: "2026-12-01T09:00:00+08:00" })],
      mergedLeads: [
        mergedLead({ id: "x", merged_into_lead_id: "s", merged_at: "2026-12-14T10:00:00+08:00", first_initiated_at: "2026-11-02T09:00:00+08:00" }),
        mergedLead({ id: "s", merged_into_lead_id: "t", merged_at: "2026-12-20T10:00:00+08:00", created_at: "2026-11-25T09:00:00+08:00", cycle: 2, first_initiated_at: "2026-11-25T09:00:00+08:00" }),
      ],
      markers: [
        marker({ lead_id: "t", cycle: 1, changed_at: "2026-12-14T10:00:00+08:00" }),
        marker({ lead_id: "t", cycle: 2, changed_at: "2026-12-20T10:00:00+08:00" }),
      ],
    }));
    expect(result.map(enquiry => [enquiry.cycle, enquiry.startedAt.toISOString()])).toEqual([
      [1, new Date("2026-11-02T09:00:00+08:00").toISOString()],
      [2, new Date("2026-11-25T09:00:00+08:00").toISOString()],
      [3, new Date("2026-12-01T09:00:00+08:00").toISOString()],
    ]);
  });

  it("owners follow marker timestamps even when later merges sit in earlier cycles", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ id: "survivor", cycle: 3, first_initiated_at: "2026-11-25T09:00:00+08:00" })],
      mergedLeads: [
        mergedLead({ id: "x", merged_into_lead_id: "survivor", merged_at: "2026-12-01T10:00:00+08:00", first_initiated_at: "2026-11-02T09:00:00+08:00" }),
        mergedLead({ id: "y", merged_into_lead_id: "survivor", merged_at: "2026-12-14T10:00:00+08:00", first_initiated_at: "2026-11-10T09:00:00+08:00" }),
      ],
      markers: [
        marker({ lead_id: "survivor", cycle: 1, changed_at: "2026-12-14T10:00:00+08:00" }),
        marker({ lead_id: "survivor", cycle: 2, changed_at: "2026-12-01T10:00:00+08:00" }),
      ],
    }));
    expect(result.map(enquiry => [enquiry.cycle, enquiry.startedAt.toISOString()])).toEqual([
      [1, new Date("2026-11-10T09:00:00+08:00").toISOString()],
      [2, new Date("2026-11-02T09:00:00+08:00").toISOString()],
      [3, new Date("2026-11-25T09:00:00+08:00").toISOString()],
    ]);
  });

  it("pairs same-instant losers sorted by created_at and id with markers sorted by cycle", () => {
    const mergedAt = "2026-12-14T10:00:00+08:00";
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ id: "survivor", cycle: 4, first_initiated_at: "2026-11-25T09:00:00+08:00" })],
      mergedLeads: [
        mergedLead({ id: "b", merged_into_lead_id: "survivor", merged_at: mergedAt, created_at: "2026-11-02T09:00:00+08:00", first_initiated_at: "2026-11-03T09:00:00+08:00" }),
        mergedLead({ id: "z", merged_into_lead_id: "survivor", merged_at: mergedAt, created_at: "2026-11-01T09:00:00+08:00", first_initiated_at: "2026-11-04T09:00:00+08:00" }),
        mergedLead({ id: "a", merged_into_lead_id: "survivor", merged_at: mergedAt, created_at: "2026-11-02T09:00:00+08:00", first_initiated_at: "2026-11-02T09:00:00+08:00" }),
      ],
      markers: [
        marker({ lead_id: "survivor", cycle: 1, changed_at: mergedAt }),
        marker({ lead_id: "survivor", cycle: 2, changed_at: mergedAt }),
        marker({ lead_id: "survivor", cycle: 3, changed_at: mergedAt }),
      ],
    }));
    expect(result.map(enquiry => [enquiry.cycle, enquiry.startedAt.toISOString()])).toEqual([
      [1, new Date("2026-11-04T09:00:00+08:00").toISOString()],
      [2, new Date("2026-11-02T09:00:00+08:00").toISOString()],
      [3, new Date("2026-11-03T09:00:00+08:00").toISOString()],
      [4, new Date("2026-11-25T09:00:00+08:00").toISOString()],
    ]);
  });

  it("keeps reopened cycles inside a merged block on their own reopen dates", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ id: "survivor", cycle: 3, first_initiated_at: "2026-11-25T09:00:00+08:00" })],
      mergedLeads: [mergedLead({ id: "x", merged_into_lead_id: "survivor", cycle: 2, first_initiated_at: "2026-11-02T09:00:00+08:00" })],
      markers: [
        marker({ lead_id: "survivor", kind: "reopened", cycle: 2, from_stage: "Won", changed_at: "2026-11-20T09:00:00+08:00" }),
        marker({ lead_id: "survivor", kind: "merged", cycle: 2, from_stage: "Lost", changed_at: "2026-12-14T10:00:00+08:00" }),
      ],
    }));
    expect(result.map(enquiry => [enquiry.cycle, enquiry.basis, enquiry.startedAt.toISOString(), enquiry.won])).toEqual([
      [1, "initiated", new Date("2026-11-02T09:00:00+08:00").toISOString(), true],
      [2, "reopened", new Date("2026-11-20T09:00:00+08:00").toISOString(), false],
      [3, "initiated", new Date("2026-11-25T09:00:00+08:00").toISOString(), false],
    ]);
  });

  it("dates repair-made cycles from jobs while the lead's active origin keeps first_initiated_at", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2, first_initiated_at: "2026-09-17T09:00:00+08:00" })],
      activityCycles: [{ lead_id: "lead", cycle: 2 }],
      jobCycles: [{ lead_id: "lead", cycle: 1, earliest_created_at: "2026-09-26T09:00:00+08:00", has_order_stage: false }],
    }));
    expect(result).toEqual([
      { leadId: "lead", cycle: 1, startedAt: new Date("2026-09-26T09:00:00+08:00"), basis: "repair_job", won: false },
      { leadId: "lead", cycle: 2, startedAt: new Date("2026-09-17T09:00:00+08:00"), basis: "initiated", won: false },
    ]);
  });

  it("omits an undatable repair cycle and uses first_initiated_at for cycle one on an activity-less repair lead", () => {
    const omitted = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2, first_initiated_at: "2026-09-17T09:00:00+08:00" })],
      activityCycles: [{ lead_id: "lead", cycle: 2 }],
    }));
    expect(omitted.map(enquiry => enquiry.cycle)).toEqual([2]);

    const activityLess = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2, first_initiated_at: "2026-09-17T09:00:00+08:00" })],
      jobCycles: [{ lead_id: "lead", cycle: 2, earliest_created_at: "2026-09-26T09:00:00+08:00", has_order_stage: false }],
    }));
    expect(activityLess.map(enquiry => [enquiry.cycle, enquiry.basis, enquiry.startedAt.toISOString()])).toEqual([
      [1, "initiated", new Date("2026-09-17T09:00:00+08:00").toISOString()],
      [2, "repair_job", new Date("2026-09-26T09:00:00+08:00").toISOString()],
    ]);
  });

  it("uses the closing marker rather than the lead's current stage for a past enquiry's won outcome", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2, funnel_stage: "Won", lead_status: "Closed – Won" })],
      markers: [marker({ kind: "reopened", cycle: 2, from_stage: "Lost", changed_at: "2026-12-03T11:00:00+08:00" })],
    }));
    expect(result.find(enquiry => enquiry.cycle === 1)?.won).toBe(false);
    expect(result.find(enquiry => enquiry.cycle === 2)?.won).toBe(true);

    const merged = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ id: "survivor", cycle: 2, funnel_stage: "Won", lead_status: "Closed – Won" })],
      mergedLeads: [mergedLead({ id: "x", merged_into_lead_id: "survivor" })],
      markers: [marker({ lead_id: "survivor", kind: "merged", cycle: 1, from_stage: "Lost", changed_at: "2026-12-14T10:00:00+08:00" })],
    }));
    expect(merged.find(enquiry => enquiry.cycle === 1)?.won).toBe(false);
    expect(merged.find(enquiry => enquiry.cycle === 2)?.won).toBe(true);
  });

  it("falls back to the latest stage event and then an order-stage job for unmarked past cycles", () => {
    const stageWon = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2 })],
      activityCycles: [{ lead_id: "lead", cycle: 2 }],
      jobCycles: [{ lead_id: "lead", cycle: 1, earliest_created_at: "2026-09-26T09:00:00+08:00", has_order_stage: false }],
      latestStageEvents: [{ lead_id: "lead", cycle: 1, to_stage: "Won" }],
    }));
    expect(stageWon.find(enquiry => enquiry.cycle === 1)?.won).toBe(true);

    const orderWon = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2 })],
      activityCycles: [{ lead_id: "lead", cycle: 2 }],
      jobCycles: [{ lead_id: "lead", cycle: 1, earliest_created_at: "2026-09-26T09:00:00+08:00", has_order_stage: true }],
      latestStageEvents: [{ lead_id: "lead", cycle: 1, to_stage: "Lost" }],
    }));
    expect(orderWon.find(enquiry => enquiry.cycle === 1)?.won).toBe(true);
  });

  it("treats null cycle columns as cycle one", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2 })],
      activityCycles: [{ lead_id: "lead", cycle: 2 }],
      jobCycles: [
        { lead_id: "lead", cycle: null, earliest_created_at: "2026-09-30T09:00:00+08:00", has_order_stage: false },
        { lead_id: "lead", cycle: 1, earliest_created_at: "2026-09-26T09:00:00+08:00", has_order_stage: true },
      ],
      latestStageEvents: [{ lead_id: "lead", cycle: null, to_stage: "Won" }],
    }));
    expect(result.find(enquiry => enquiry.cycle === 1)).toMatchObject({ basis: "repair_job", won: true, startedAt: new Date("2026-09-26T09:00:00+08:00") });
  });

  it("dates an origin from its job when first_initiated_at is missing", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ first_initiated_at: null })],
      jobCycles: [{ lead_id: "lead", cycle: 1, earliest_created_at: "2026-09-26T09:00:00+08:00", has_order_stage: false }],
    }));
    expect(result).toEqual([
      { leadId: "lead", cycle: 1, startedAt: new Date("2026-09-26T09:00:00+08:00"), basis: "repair_job", won: false },
    ]);
  });

  it("treats a merged block without a matching owner as repair-made", () => {
    const result = resolveEnquiryCohort(cohort({
      liveLeads: [liveLead({ cycle: 2, first_initiated_at: "2026-11-25T09:00:00+08:00" })],
      markers: [marker({ cycle: 1, changed_at: "2026-12-14T10:00:00+08:00" })],
      jobCycles: [{ lead_id: "lead", cycle: 1, earliest_created_at: "2026-11-02T09:00:00+08:00", has_order_stage: false }],
    }));
    expect(result.map(enquiry => [enquiry.cycle, enquiry.basis])).toEqual([
      [1, "repair_job"],
      [2, "initiated"],
    ]);
  });
});
