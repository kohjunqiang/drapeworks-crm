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

export type AnalyticsPeriod = {
  start: Date;
  end: Date | null;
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
const withinPeriod = (at: number, period: AnalyticsPeriod) => at >= period.start.getTime() && (period.end === null || at < period.end.getTime());

const earliestAppointmentEventAtByEnquiry = (events: AnalyticsAppointmentEvent[], eventType: "booked" | "completed") => {
  const earliest = new Map<string, number>();
  for (const event of events.filter(event => event.event_type === eventType)) {
    const key = enquiryKey(event.lead_id, event.cycle);
    const at = instant(event.occurred_at);
    earliest.set(key, Math.min(earliest.get(key) ?? at, at));
  }
  return earliest;
};

// Conversion belongs to the month of an enquiry's first real booking. Later
// bookings are not conversions, so a cancelled visit rebooked in another month
// is never counted twice.
const appointmentOutcomeSets = (
  appointmentEvents: AnalyticsAppointmentEvent[],
  stageEvents: AnalyticsStageEvent[],
  period: AnalyticsPeriod,
) => {
  const firstBookedAt = earliestAppointmentEventAtByEnquiry(appointmentEvents, "booked");
  const completedAt = earliestAppointmentEventAtByEnquiry(appointmentEvents, "completed");
  const trackingStart = APPOINTMENT_TRACKING_STARTED_AT.getTime();
  const booked = new Set<string>();
  for (const [key, at] of firstBookedAt) {
    if (at >= trackingStart && withinPeriod(at, period)) booked.add(key);
  }
  const attended = new Set([...booked].filter(key => completedAt.has(key)));
  const latestWonAt = new Map<string, number>();
  for (const event of stageEvents.filter(event => event.to_stage === "Won")) {
    const key = enquiryKey(event.lead_id, event.cycle);
    const at = instant(event.changed_at);
    latestWonAt.set(key, Math.max(latestWonAt.get(key) ?? at, at));
  }
  const appointmentWins = new Set<string>();
  for (const key of attended) {
    const completed = completedAt.get(key);
    const wonAt = latestWonAt.get(key);
    if (completed !== undefined && wonAt !== undefined && wonAt >= completed) appointmentWins.add(key);
  }
  return { booked, attended, appointmentWins };
};

export function calculatePeriodActivity(
  appointmentEvents: AnalyticsAppointmentEvent[],
  stageEvents: AnalyticsStageEvent[],
  period: AnalyticsPeriod,
): PeriodActivity {
  const outcomes = appointmentOutcomeSets(appointmentEvents, stageEvents, period);
  const won = new Set(stageEvents
    .filter(event => event.to_stage === "Won" && withinPeriod(instant(event.changed_at), period))
    .map(event => enquiryKey(event.lead_id, event.cycle)));
  return {
    booked: outcomes.booked.size,
    attended: outcomes.attended.size,
    won: won.size,
    appointmentWins: outcomes.appointmentWins.size,
    appointmentAttendanceRate: rate(outcomes.attended.size, outcomes.booked.size),
    appointmentClosingRate: rate(outcomes.appointmentWins.size, outcomes.attended.size),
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
  const cohortEvents = appointmentEvents.filter(event => leadByKey.has(enquiryKey(event.lead_id, event.cycle)));
  const events = cohortEvents.filter(event => instant(event.occurred_at) >= trackingStart);
  const trackedStageEvents = stageEvents.filter(event =>
    leadByKey.has(enquiryKey(event.lead_id, event.cycle)) && instant(event.changed_at) >= trackingStart
  );
  const outcomes = appointmentOutcomeSets(cohortEvents, trackedStageEvents, { start: APPOINTMENT_TRACKING_STARTED_AT, end: null });
  const won = new Set(leads.filter(lead => lead.won).map(lead => enquiryKey(lead.id, lead.cycle)));
  const curtainsBlinds = new Set(leads.filter(lead => lead.primary_product != null && CURTAINS_BLINDS_PRODUCTS.has(lead.primary_product)).map(lead => enquiryKey(lead.id, lead.cycle)));
  const mesh = new Set(leads.filter(lead => lead.primary_product === "Mesh").map(lead => enquiryKey(lead.id, lead.cycle)));
  const categorizedProducts = curtainsBlinds.size + mesh.size;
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
    booked: outcomes.booked.size,
    attended: outcomes.attended.size,
    appointmentWins: outcomes.appointmentWins.size,
    won: won.size,
    cancelled: events.filter(item => item.event_type === "cancelled").length,
    noShow: events.filter(item => item.event_type === "no_show").length,
    leadToAppointmentRate: rate(outcomes.booked.size, leads.length),
    appointmentAttendanceRate: rate(outcomes.attended.size, outcomes.booked.size),
    appointmentClosingRate: rate(outcomes.appointmentWins.size, outcomes.attended.size),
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
      booked: uniqueDetails(outcomes.booked),
      attended: uniqueDetails(outcomes.attended),
      appointmentWins: uniqueDetails(outcomes.appointmentWins),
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
