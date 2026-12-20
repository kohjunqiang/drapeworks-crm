import { financialEnquiryKey } from "./financial-values";
import type { FunnelStage, PrimaryProduct } from "./funnel-types";

export const APPOINTMENT_TRACKING_STARTED_AT = new Date("2026-09-01T00:00:00+08:00");

export type AnalyticsLead = {
  id: string;
  name: string;
  lead_ref: string;
  funnel_stage: FunnelStage;
  lead_status: string;
  primary_product: PrimaryProduct | null;
  cycle: number;
  won: boolean;
};

export type AnalyticsAppointmentEvent = {
  id: string;
  lead_id: string;
  cycle: number | null;
  event_type: "booked" | "rescheduled" | "completed" | "cancelled" | "no_show";
  occurred_at: Date | string;
  is_backfilled: boolean;
};

export type AnalyticsStageEvent = {
  lead_id: string;
  cycle: number | null;
  to_stage: FunnelStage;
  changed_at: Date | string;
};

export type AnalyticsDrilldownItem = {
  key: string;
  leadId: string;
  cycle: number;
  name: string;
  leadRef: string;
  occurredAt?: string;
};

export type PeriodActivity = {
  booked: number;
  attended: number;
  won: number;
  appointmentWins: number;
  appointmentAttendanceRate: number | null;
  appointmentClosingRate: number | null;
};

// Split products roll up into the historical combined bucket so the aggregate
// and its drilldown stay comparable across the rename.
const CURTAINS_BLINDS_PRODUCTS: ReadonlySet<string> = new Set(["Curtains / Blinds", "Curtains", "Blinds"]);

const rate = (numerator: number, denominator: number) => denominator ? Math.round(numerator / denominator * 1000) / 10 : null;
const instant = (value: Date | string) => new Date(value).getTime();
const enquiryKey = (leadId: string, cycle: number | null | undefined) => financialEnquiryKey(leadId, cycle ?? 1);

export function calculatePeriodActivity(
  appointmentEvents: AnalyticsAppointmentEvent[],
  stageEvents: AnalyticsStageEvent[],
): PeriodActivity {
  // A conversion is recorded when the lead enters Attend Appointment. The
  // scheduled appointment date—and an appointment row on its own—must not
  // change the month in which that conversion is counted.
  const booked = new Set(stageEvents
    .filter(event => event.to_stage === "Attend Appointment")
    .map(event => enquiryKey(event.lead_id, event.cycle)));
  const completedAt = new Map<string, number>();
  for (const event of appointmentEvents.filter(event => event.event_type === "completed")) {
    const key = enquiryKey(event.lead_id, event.cycle);
    const at = instant(event.occurred_at);
    completedAt.set(key, Math.min(completedAt.get(key) ?? at, at));
  }
  const attended = new Set(completedAt.keys());
  const won = new Set(stageEvents.filter(event => event.to_stage === "Won").map(event => enquiryKey(event.lead_id, event.cycle)));
  const appointmentWins = new Set(stageEvents.filter(event => {
    const key = enquiryKey(event.lead_id, event.cycle);
    const completed = completedAt.get(key);
    return event.to_stage === "Won" && completed !== undefined && instant(event.changed_at) >= completed;
  }).map(event => enquiryKey(event.lead_id, event.cycle)));
  return {
    booked: booked.size,
    attended: attended.size,
    won: won.size,
    appointmentWins: appointmentWins.size,
    appointmentAttendanceRate: rate(attended.size, booked.size),
    appointmentClosingRate: rate(appointmentWins.size, attended.size),
  };
}

export function calculateLeadAnalytics(
  leads: AnalyticsLead[],
  appointmentEvents: AnalyticsAppointmentEvent[],
  stageEvents: AnalyticsStageEvent[],
  elapsedDays: number,
) {
  const leadByKey = new Map(leads.map(lead => [enquiryKey(lead.id, lead.cycle), lead]));
  const trackingStart = APPOINTMENT_TRACKING_STARTED_AT.getTime();
  const events = appointmentEvents.filter(event => leadByKey.has(enquiryKey(event.lead_id, event.cycle)) && instant(event.occurred_at) >= trackingStart);
  // Every terminal/reschedule event proves that an appointment existed. This
  // matters for the one-time backfill: an older booking may predate the
  // tracking boundary while its completion was captured after it.
  const trackedStageEvents = stageEvents.filter(event =>
    leadByKey.has(enquiryKey(event.lead_id, event.cycle)) && instant(event.changed_at) >= trackingStart
  );
  // Conversion is defined by the lead entering Attend Appointment. Calendar
  // rows remain the source of truth for attendance, cancellation and no-show.
  const booked = new Set(trackedStageEvents
    .filter(event => event.to_stage === "Attend Appointment")
    .map(event => enquiryKey(event.lead_id, event.cycle)));
  const completedAt = new Map<string, number>();
  for (const event of events.filter(event => event.event_type === "completed")) {
    const key = enquiryKey(event.lead_id, event.cycle);
    const at = instant(event.occurred_at);
    completedAt.set(key, Math.min(completedAt.get(key) ?? at, at));
  }
  const attended = new Set(completedAt.keys());
  const won = new Set(leads.filter(lead => lead.won).map(lead => enquiryKey(lead.id, lead.cycle)));
  const curtainsBlinds = new Set(leads.filter(lead => lead.primary_product != null && CURTAINS_BLINDS_PRODUCTS.has(lead.primary_product)).map(lead => enquiryKey(lead.id, lead.cycle)));
  const mesh = new Set(leads.filter(lead => lead.primary_product === "Mesh").map(lead => enquiryKey(lead.id, lead.cycle)));
  const categorizedProducts = curtainsBlinds.size + mesh.size;
  const orderedWins = new Set(trackedStageEvents.filter(event => {
    if (event.to_stage !== "Won") return false;
    const key = enquiryKey(event.lead_id, event.cycle);
    const completed = completedAt.get(key);
    return completed !== undefined && instant(event.changed_at) >= completed;
  }).map(event => enquiryKey(event.lead_id, event.cycle)));
  const detailForEnquiry = (enquiryKey: string, key = enquiryKey, occurredAt?: Date | string): AnalyticsDrilldownItem | null => {
    const lead = leadByKey.get(enquiryKey);
    return lead ? { key, leadId: lead.id, cycle: lead.cycle, name: lead.name, leadRef: lead.lead_ref, ...(occurredAt ? { occurredAt: new Date(occurredAt).toISOString() } : {}) } : null;
  };
  const uniqueDetails = (keys: Iterable<string>) => [...keys].map(key => detailForEnquiry(key)).filter((item): item is AnalyticsDrilldownItem => item !== null);
  const eventDetails = (type: AnalyticsAppointmentEvent["event_type"]) => events.filter(event => event.event_type === type)
    .map(event => detailForEnquiry(enquiryKey(event.lead_id, event.cycle), event.id, event.occurred_at))
    .filter((item): item is AnalyticsDrilldownItem => item !== null);

  return {
    leads: leads.length,
    averageLeadsPerDay: elapsedDays ? Math.round(leads.length / elapsedDays * 10) / 10 : 0,
    booked: booked.size,
    attended: attended.size,
    appointmentWins: orderedWins.size,
    won: won.size,
    cancelled: events.filter(item => item.event_type === "cancelled").length,
    noShow: events.filter(item => item.event_type === "no_show").length,
    leadToAppointmentRate: rate(booked.size, leads.length),
    appointmentAttendanceRate: rate(attended.size, booked.size),
    appointmentClosingRate: rate(orderedWins.size, attended.size),
    leadToSalesRate: rate(won.size, leads.length),
    productMix: {
      curtainsBlinds: curtainsBlinds.size,
      mesh: mesh.size,
      curtainsBlindsRate: rate(curtainsBlinds.size, categorizedProducts),
      meshRate: rate(mesh.size, categorizedProducts),
      categorized: categorizedProducts,
      unclassified: leads.length - categorizedProducts,
    },
    backfilledEventCount: events.filter(event => event.is_backfilled).length,
    details: {
      leads: uniqueDetails(leads.map(lead => enquiryKey(lead.id, lead.cycle))),
      booked: uniqueDetails(booked),
      attended: uniqueDetails(attended),
      appointmentWins: uniqueDetails(orderedWins),
      won: uniqueDetails(won),
      curtainsBlinds: uniqueDetails(curtainsBlinds),
      mesh: uniqueDetails(mesh),
      cancelled: eventDetails("cancelled"),
      noShow: eventDetails("no_show"),
    },
  };
}

export function analyticsMonthWindow(requestedMonth: string | undefined, today: string) {
  const currentMonth = today.slice(0, 7);
  const month = requestedMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : currentMonth;
  const [year, monthNumber] = month.split("-").map(Number);
  const nextYear = monthNumber === 12 ? year + 1 : year;
  const nextMonthNumber = monthNumber === 12 ? 1 : monthNumber + 1;
  const nextMonth = `${nextYear}-${String(nextMonthNumber).padStart(2, "0")}`;
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const elapsedDays = month < currentMonth ? daysInMonth : month > currentMonth ? 0 : Number(today.slice(8, 10));
  return {
    month, elapsedDays, daysInMonth,
    start: new Date(`${month}-01T00:00:00+08:00`),
    end: new Date(`${nextMonth}-01T00:00:00+08:00`),
  };
}

export function inclusiveCalendarDays(start: string | null, end: string) {
  if (!start) return 0;
  return Math.max(0, Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1);
}
