import { describe, expect, it } from "vitest";
import { analyticsMonthWindow, calculateLeadAnalytics, calculatePeriodActivity, inclusiveCalendarDays, type AnalyticsAppointmentEvent, type AnalyticsLead, type AnalyticsStageEvent } from "./analytics";
import { resolveEnquiryCohort } from "./enquiry-cohort";

const lead = (overrides: Partial<AnalyticsLead> = {}): AnalyticsLead => ({
  id: "a",
  name: "A",
  lead_ref: "L-A",
  funnel_stage: "Qualify Lead",
  lead_status: "Active",
  primary_product: null,
  cycle: 1,
  won: false,
  ...overrides,
});

const appointmentEvent = (overrides: Partial<AnalyticsAppointmentEvent> = {}): AnalyticsAppointmentEvent => ({
  id: "event",
  lead_id: "a",
  cycle: 1,
  event_type: "booked",
  occurred_at: "2026-09-01T00:00:00Z",
  is_backfilled: false,
  ...overrides,
});

const stageEvent = (overrides: Partial<AnalyticsStageEvent> = {}): AnalyticsStageEvent => ({
  lead_id: "a",
  cycle: 1,
  to_stage: "Attend Appointment",
  changed_at: "2026-09-01T00:00:00Z",
  ...overrides,
});

describe("lead analytics", () => {
  it("calculates a coherent cohort funnel and deduplicates repeat appointments", () => {
    const leads = [
      lead({ funnel_stage: "Won", lead_status: "Closed – Won", primary_product: "Curtains / Blinds", won: true }),
      lead({ id: "b", name: "B", lead_ref: "L-B", funnel_stage: "Attend Appointment", primary_product: "Mesh" }),
      lead({ id: "c", name: "C", lead_ref: "L-C" }),
      lead({ id: "d", name: "D", lead_ref: "L-D", primary_product: "Both" }),
    ];
    const events = [
      appointmentEvent({ id: "a-booked", occurred_at: "2026-09-01T01:00:00Z" }),
      appointmentEvent({ id: "a-completed", event_type: "completed", occurred_at: "2026-09-02T01:00:00Z" }),
      appointmentEvent({ id: "a-cancelled", event_type: "cancelled", occurred_at: "2026-09-03T01:00:00Z" }),
      appointmentEvent({ id: "b-booked", lead_id: "b", occurred_at: "2026-09-01T02:00:00Z" }),
      appointmentEvent({ id: "b-no-show", lead_id: "b", event_type: "no_show", occurred_at: "2026-09-02T02:00:00Z" }),
    ];
    const result = calculateLeadAnalytics(leads, events, [
      stageEvent({ changed_at: "2026-09-01T00:00:00Z" }),
      stageEvent({ lead_id: "b", changed_at: "2026-09-01T00:00:00Z" }),
      stageEvent({ to_stage: "Won", changed_at: "2026-09-04T01:00:00Z" }),
    ], 2);
    expect(result).toMatchObject({ leads: 4, averageLeadsPerDay: 2, booked: 2, attended: 1, appointmentWins: 1, won: 1, cancelled: 1, noShow: 1, leadToAppointmentRate: 50, appointmentAttendanceRate: 50, appointmentClosingRate: 100, leadToSalesRate: 25, backfilledEventCount: 0 });
    expect(result.details.appointmentWins).toEqual([{ key: "a#1", leadId: "a", cycle: 1, name: "A", leadRef: "L-A" }]);
    expect(result.details.cancelled[0]).toMatchObject({ key: "a-cancelled", leadId: "a", cycle: 1 });
    expect(result.productMix).toEqual({ curtainsBlinds: 1, mesh: 1, curtainsBlindsRate: 50, meshRate: 50, categorized: 2, unclassified: 2 });
  });
  it("rolls split Curtains and Blinds products into the combined aggregate and drilldown", () => {
    const leads = [
      lead({ primary_product: "Curtains" }),
      lead({ id: "b", name: "B", lead_ref: "L-B", primary_product: "Blinds" }),
      lead({ id: "c", name: "C", lead_ref: "L-C", primary_product: "Curtains / Blinds" }),
      lead({ id: "d", name: "D", lead_ref: "L-D", primary_product: "Mesh" }),
      lead({ id: "e", name: "E", lead_ref: "L-E", primary_product: "Both" }),
    ];
    const result = calculateLeadAnalytics(leads, [], [], 1);
    expect(result.productMix).toEqual({ curtainsBlinds: 3, mesh: 1, curtainsBlindsRate: 75, meshRate: 25, categorized: 4, unclassified: 1 });
    expect(result.details.curtainsBlinds.map(item => item.leadId)).toEqual(["a", "b", "c"]);
  });
  it("uses null rather than a misleading zero percent without a denominator", () => {
    const result = calculateLeadAnalytics([], [], [], 0);
    expect(result.leadToAppointmentRate).toBeNull();
    expect(result.appointmentClosingRate).toBeNull();
  });
  it("does not count a win that happened before appointment attendance", () => {
    const leads = [lead({ funnel_stage: "Won", lead_status: "Closed – Won", won: true })];
    const events = [
      appointmentEvent({ id: "booked", occurred_at: "2026-09-02T00:00:00Z" }),
      appointmentEvent({ id: "completed", event_type: "completed", occurred_at: "2026-09-03T00:00:00Z" }),
    ];
    expect(calculateLeadAnalytics(leads, events, [stageEvent({ to_stage: "Won", changed_at: "2026-09-01T00:00:00Z" })], 3).appointmentWins).toBe(0);
  });
  it("counts a transition to Attend Appointment without double-counting a scheduler event", () => {
    const leads = [lead({ funnel_stage: "Attend Appointment" })];
    const events = [appointmentEvent({ id: "booked", cycle: null, occurred_at: "2026-09-02T01:00:00Z" })];
    const stageEvents = [stageEvent({ cycle: null, changed_at: "2026-09-02T00:00:00Z" })];
    const result = calculateLeadAnalytics(leads, events, stageEvents, 2);
    expect(result.booked).toBe(1);
    expect(result.details.booked).toHaveLength(1);
    expect(result.details.booked[0].key).toBe("a#1");
  });
  it("counts a stage-only transition to Attend Appointment as appointment evidence", () => {
    const leads = [lead({ funnel_stage: "Attend Appointment" })];
    const stageEvents = [stageEvent({ changed_at: "2026-09-02T00:00:00Z" })];
    expect(calculateLeadAnalytics(leads, [], stageEvents, 2).booked).toBe(1);
  });
  it("does not treat an appointment row alone as a lead conversion", () => {
    const leads = [lead({ funnel_stage: "Attend Appointment" })];
    const events = [appointmentEvent({ id: "booked", occurred_at: "2026-09-02T01:00:00Z" })];
    expect(calculateLeadAnalytics(leads, events, [], 2).booked).toBe(0);
    expect(calculatePeriodActivity(events, [])).toMatchObject({ booked: 0 });
  });
  it("counts period activity by event date and deduplicates booking evidence by enquiry", () => {
    const appointments = [
      appointmentEvent({ id: "booked", occurred_at: "2026-09-02T00:00:00Z" }),
      appointmentEvent({ id: "completed", lead_id: "b", event_type: "completed", occurred_at: "2026-09-02T01:00:00Z" }),
    ];
    const stages = [
      stageEvent({ changed_at: "2026-09-02T00:00:00Z" }),
      stageEvent({ lead_id: "c", changed_at: "2026-09-02T00:00:00Z" }),
      stageEvent({ lead_id: "b", to_stage: "Won", changed_at: "2026-09-02T02:00:00Z" }),
    ];
    expect(calculatePeriodActivity(appointments, stages)).toEqual({
      booked: 2, attended: 1, won: 1, appointmentWins: 1,
      appointmentAttendanceRate: 50, appointmentClosingRate: 100,
    });
  });
  it("keeps funnel evidence inside its own enquiry", () => {
    const leads = [
      lead({ cycle: 1 }),
      lead({ cycle: 2, funnel_stage: "Send Quotation" }),
    ];
    const cycle1Appointments = [
      appointmentEvent({ id: "completed-cycle-1", event_type: "completed", cycle: 1, occurred_at: "2026-09-03T00:00:00Z" }),
      appointmentEvent({ id: "cancelled-cycle-1", event_type: "cancelled", cycle: 1, occurred_at: "2026-09-04T00:00:00Z" }),
      appointmentEvent({ id: "no-show-cycle-1", event_type: "no_show", cycle: 1, occurred_at: "2026-09-05T00:00:00Z" }),
    ];
    const cycle1Stages = [stageEvent({ cycle: 1, changed_at: "2026-09-02T00:00:00Z" })];
    const result = calculateLeadAnalytics(leads, cycle1Appointments, cycle1Stages, 2);
    expect(result).toMatchObject({ booked: 1, attended: 1, cancelled: 1, noShow: 1 });
    expect(result.details.booked.map(item => item.key)).toEqual(["a#1"]);
    expect(result.details.attended.map(item => item.key)).toEqual(["a#1"]);
    expect(calculateLeadAnalytics([leads[1]], cycle1Appointments, cycle1Stages, 2)).toMatchObject({ booked: 0, attended: 0, cancelled: 0, noShow: 0 });
  });
  it("counts the same lead once per enquiry when both enquiries converted in the period", () => {
    const appointments = [
      appointmentEvent({ id: "completed-cycle-1", event_type: "completed", cycle: 1, occurred_at: "2026-09-02T01:00:00Z" }),
      appointmentEvent({ id: "completed-cycle-2", event_type: "completed", cycle: 2, occurred_at: "2026-09-03T01:00:00Z" }),
    ];
    const stages = [
      stageEvent({ cycle: 1, changed_at: "2026-09-02T00:00:00Z" }),
      stageEvent({ cycle: 2, changed_at: "2026-09-03T00:00:00Z" }),
      stageEvent({ cycle: 1, to_stage: "Won", changed_at: "2026-09-02T02:00:00Z" }),
      stageEvent({ cycle: 2, to_stage: "Won", changed_at: "2026-09-03T02:00:00Z" }),
    ];
    expect(calculatePeriodActivity(appointments, stages)).toMatchObject({ booked: 2, attended: 2, won: 2, appointmentWins: 2 });
  });
  it("counts a returning customer's monthly cohorts with that enquiry's own won outcome", () => {
    const enquiries = resolveEnquiryCohort({
      liveLeads: [{ id: "a", cycle: 2, first_initiated_at: "2026-09-05T09:00:00+08:00", funnel_stage: "Send Quotation", lead_status: "Active" }],
      mergedLeads: [],
      markers: [{ lead_id: "a", cycle: 2, kind: "reopened", from_stage: "Won", changed_at: "2026-12-03T11:00:00+08:00" }],
      activityCycles: [],
      jobCycles: [],
      latestStageEvents: [],
    });
    const cohortForMonth = (month: string) => {
      const window = analyticsMonthWindow(month, "2026-12-20");
      return enquiries.filter(enquiry => enquiry.startedAt >= window.start && enquiry.startedAt < window.end)
        .map(enquiry => lead({ cycle: enquiry.cycle, won: enquiry.won, funnel_stage: "Send Quotation" }));
    };
    const september = calculateLeadAnalytics(cohortForMonth("2026-09"), [], [], 30);
    const december = calculateLeadAnalytics(cohortForMonth("2026-12"), [], [], 20);
    expect(september).toMatchObject({ leads: 1, won: 1, leadToSalesRate: 100 });
    expect(december).toMatchObject({ leads: 1, won: 0, leadToSalesRate: 0 });
  });
  it("ignores appointment events before the tracking boundary", () => {
    const leads = [lead()];
    const events = [appointmentEvent({ id: "old", occurred_at: "2026-08-31T15:59:59Z", is_backfilled: true })];
    expect(calculateLeadAnalytics(leads, events, [], 1).booked).toBe(0);
  });
  it("uses elapsed days for the current month and full days for a past month", () => {
    expect(analyticsMonthWindow(undefined, "2026-09-12")).toMatchObject({ month: "2026-09", elapsedDays: 12, daysInMonth: 30 });
    expect(analyticsMonthWindow("2026-02", "2026-09-12")).toMatchObject({ elapsedDays: 28, daysInMonth: 28 });
  });
  it("counts all-time calendar days inclusively", () => {
    expect(inclusiveCalendarDays("2026-08-30", "2026-09-01")).toBe(3);
    expect(inclusiveCalendarDays(null, "2026-09-01")).toBe(0);
  });
});
