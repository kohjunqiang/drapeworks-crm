import "server-only";

import { sql, type Kysely } from "kysely";

import type { DB } from "@/lib/db/schema";
import {
  filterCustomerInstallationCandidateDates,
  orderInstallationAppointmentSource,
} from "@/lib/fulfilment/installation-notice";
import { canScheduleInstallation } from "@/lib/fulfilment/status";
import { addDays } from "@/lib/leads/sg-date";
import { primaryOrderIdentifier } from "@/lib/orders/reference";
import { canonicalizePhone } from "@/lib/phone";
import { fulfilmentArrangementSchema } from "@/lib/validation/fulfilment";

import {
  defaults,
  estimate,
  offer as buildOffer,
  shippingMinimum,
  type Job,
  type DurationRates,
  type Rules,
  type Session,
  type Slot,
  type Work,
} from "./rules";

export const DEFAULT_CREW = "00000000-0000-4000-8000-000000000001";

export class SchedulingOrderUnavailable extends Error {}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LATEST_AM_START_MINUTE = 11 * 60 + 30;
const PM_START_MINUTE = 14 * 60;

export type CapacityJob = Job & {
  durationMinutes: number;
  time?: string;
  orderId: string;
  summary: string;
  address: string;
  installerToken: string;
  reference: string;
};

export type CapacityOffer = {
  work: Work;
  slots: Slot[];
  start: string | null;
  end: string | null;
  locked: boolean;
  reason: string | null;
  booking: CurrentArrangement | null;
  minimumDates: number;
};

function assertIsoDate(value: string, label: string): void {
  if (!ISO_DATE.test(value)) throw new Error(`${label} must use YYYY-MM-DD`);
}

function assertUuid(value: string, label: string): void {
  if (!UUID.test(value)) throw new Error(`${label} must be a UUID`);
}

/**
 * Catalogue-only schema probe. This deliberately does not select from the new
 * tables: a missing table must produce false, not a relation error masquerading
 * as a capacity failure.
 */
export async function ready(trx: Kysely<DB>): Promise<boolean> {
  const result = await sql<{ ready: boolean }>`
    with required_tables(relname) as (
      values
        ('customers'),
        ('fulfilment_arrangements'),
        ('installation_booking_settings'),
        ('installation_crews'),
        ('installation_links'),
        ('installation_sessions'),
        ('installation_shifts'),
        ('installation_tasks'),
        ('mesh_panels'),
        ('order_shipments'),
        ('orders'),
        ('rooms'),
        ('windows')
    ),
    required_columns(relname, attname) as (
      values
        ('customers', 'id'),
        ('customers', 'mobile'),
        ('fulfilment_arrangements', 'address'),
        ('fulfilment_arrangements', 'cancelled_at'),
        ('fulfilment_arrangements', 'capacity_duration_mins'),
        ('fulfilment_arrangements', 'duration_mins'),
        ('fulfilment_arrangements', 'id'),
        ('fulfilment_arrangements', 'installation_crew_id'),
        ('fulfilment_arrangements', 'installer_token'),
        ('fulfilment_arrangements', 'order_id'),
        ('fulfilment_arrangements', 'scheduled_at'),
        ('fulfilment_arrangements', 'updated_at'),
        ('installation_booking_settings', 'afternoon_max_minutes'),
        ('installation_booking_settings', 'blind_minutes'),
        ('installation_booking_settings', 'buffer_minutes'),
        ('installation_booking_settings', 'customer_notice_days'),
        ('installation_booking_settings', 'double_minutes'),
        ('installation_booking_settings', 'mesh_minutes'),
        ('installation_booking_settings', 'minimum_dates'),
        ('installation_booking_settings', 'shipping_days'),
        ('installation_booking_settings', 'single_minutes'),
        ('installation_booking_settings', 'singleton'),
        ('installation_booking_settings', 'track_only_minutes'),
        ('installation_booking_settings', 'window_days'),
        ('installation_crews', 'active'),
        ('installation_crews', 'id'),
        ('installation_crews', 'name'),
        ('installation_crews', 'pin_hashes'),
        ('installation_links', 'created_at'),
        ('installation_links', 'created_by'),
        ('installation_links', 'crew_id'),
        ('installation_links', 'expires_at'),
        ('installation_links', 'failed_attempts'),
        ('installation_links', 'id'),
        ('installation_links', 'kind'),
        ('installation_links', 'locked_until'),
        ('installation_links', 'order_id'),
        ('installation_links', 'revoked_at'),
        ('installation_links', 'token'),
        ('installation_sessions', 'expires_at'),
        ('installation_sessions', 'id'),
        ('installation_sessions', 'identity_hash'),
        ('installation_sessions', 'link_id'),
        ('installation_sessions', 'secret_hash'),
        ('installation_shifts', 'available'),
        ('installation_shifts', 'crew_id'),
        ('installation_shifts', 'date'),
        ('installation_shifts', 'session'),
        ('installation_shifts', 'updated_at'),
        ('installation_tasks', 'created_at'),
        ('installation_tasks', 'id'),
        ('installation_tasks', 'kind'),
        ('installation_tasks', 'note'),
        ('installation_tasks', 'order_id'),
        ('installation_tasks', 'owner'),
        ('installation_tasks', 'resolved_at'),
        ('installation_tasks', 'resolved_by'),
        ('mesh_panels', 'id'),
        ('mesh_panels', 'room_id'),
        ('order_shipments', 'not_needed'),
        ('order_shipments', 'order_id'),
        ('order_shipments', 'overseas_freight_assigned_at'),
        ('order_shipments', 'overseas_freight_number'),
        ('orders', 'current_status'),
        ('orders', 'customer_id'),
        ('orders', 'display_id'),
        ('orders', 'id'),
        ('orders', 'order_reference'),
        ('orders', 'site_address'),
        ('orders', 'stage'),
        ('rooms', 'id'),
        ('rooms', 'order_id'),
        ('windows', 'blind_type_id'),
        ('windows', 'day_curtain_type_id'),
        ('windows', 'day_track_required'),
        ('windows', 'night_curtain_type_id'),
        ('windows', 'night_track_required'),
        ('windows', 'no_installation'),
        ('windows', 'room_id'),
        ('windows', 'track_kind'),
        ('windows', 'track_only')
    )
    select (
      (select count(*) from required_tables rt
        where to_regclass('public.' || rt.relname) is not null)
        = (select count(*) from required_tables)
      and not exists (
        select 1
        from required_columns rc
        left join pg_catalog.pg_attribute a
          on a.attrelid = to_regclass('public.' || rc.relname)
         and a.attname = rc.attname
         and a.attnum > 0
         and not a.attisdropped
        where a.attrelid is null
      )
      and (select count(*)
        from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname in (
            'installation_crews',
            'installation_links',
            'installation_sessions',
            'installation_shifts',
            'installation_tasks'
          )
          and c.relrowsecurity)
        = 5
    ) as ready
  `.execute(trx);

  if (!result.rows[0]?.ready) return false;
  const crew = await trx
    .selectFrom("installation_crews")
    .select("id")
    .where("id", "=", DEFAULT_CREW)
    .where("active", "=", true)
    .executeTakeFirst();
  return crew !== undefined;
}

/** Serialize every staff, crew and customer scheduling write in one transaction-scoped lock. */
export async function lockSchedule(trx: Kysely<DB>): Promise<void> {
  await sql`select pg_advisory_xact_lock(81720261216)`.execute(trx);
}

export async function readRules(trx: Kysely<DB>): Promise<Rules> {
  const row = await trx
    .selectFrom("installation_booking_settings")
    .select([
      "shipping_days",
      "window_days",
      "afternoon_max_minutes",
      "buffer_minutes",
      "minimum_dates",
      "blind_minutes",
      "single_minutes",
      "double_minutes",
      "mesh_minutes",
      "track_only_minutes",
    ])
    .where("singleton", "=", true)
    .executeTakeFirst();
  if (!row) throw new Error("Installation booking settings are not initialized");
  return {
    shippingDays: row.shipping_days,
    windowDays: row.window_days,
    afternoonMaxMinutes: row.afternoon_max_minutes,
    bufferMinutes: row.buffer_minutes,
    minimumDates: row.minimum_dates,
    blindMinutes: row.blind_minutes,
    singleMinutes: row.single_minutes,
    doubleMinutes: row.double_minutes,
    meshMinutes: row.mesh_minutes,
    trackOnlyMinutes: row.track_only_minutes,
  };
}

async function loadOrderCore(trx: Kysely<DB>, orderId: string) {
  assertUuid(orderId, "Order id");
  const order = await trx
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "orders.current_status as currentStatus",
      "orders.site_address as siteAddress",
      "customers.mobile as customerMobile",
    ])
    .where("orders.id", "=", orderId)
    .where("orders.stage", "=", "order")
    .executeTakeFirst();
  if (!order) throw new SchedulingOrderUnavailable("Order not found");
  return order;
}

type InstallationInputs = {
  windowsByOrder: Map<string, Parameters<typeof estimate>[0]>;
  meshCountByOrder: Map<string, number>;
};

async function loadInstallationInputs(
  trx: Kysely<DB>,
  orderIds: readonly string[],
): Promise<InstallationInputs> {
  const windowsByOrder = new Map<string, Parameters<typeof estimate>[0]>();
  const meshCountByOrder = new Map<string, number>();
  if (orderIds.length === 0) return { windowsByOrder, meshCountByOrder };

  const windows = await trx
    .selectFrom("rooms")
    .innerJoin("windows", "windows.room_id", "rooms.id")
    .select([
      "rooms.order_id as orderId",
      "windows.no_installation",
      "windows.blind_type_id",
      "windows.track_only",
      "windows.track_kind",
      "windows.day_track_required",
      "windows.night_track_required",
      "windows.day_curtain_type_id",
      "windows.night_curtain_type_id",
    ])
    .where("rooms.order_id", "in", [...orderIds])
    .execute();
  for (const row of windows) {
    const rows = windowsByOrder.get(row.orderId) ?? [];
    rows.push({
      no_installation: row.no_installation,
      blind_type_id: row.blind_type_id,
      track_only: row.track_only,
      track_kind: row.track_kind,
      day_track_required: row.day_track_required,
      night_track_required: row.night_track_required,
      day_curtain_type_id: row.day_curtain_type_id,
      night_curtain_type_id: row.night_curtain_type_id,
    });
    windowsByOrder.set(row.orderId, rows);
  }

  const meshCounts = await trx
    .selectFrom("rooms")
    .innerJoin("mesh_panels", "mesh_panels.room_id", "rooms.id")
    .select([
      "rooms.order_id as orderId",
      sql<number>`count(*)::int`.as("meshCount"),
    ])
    .where("rooms.order_id", "in", [...orderIds])
    .groupBy("rooms.order_id")
    .execute();
  for (const row of meshCounts) {
    meshCountByOrder.set(row.orderId, row.meshCount);
  }
  return { windowsByOrder, meshCountByOrder };
}

function estimateOrder(
  orderId: string,
  inputs: InstallationInputs,
  rates: DurationRates,
): Work {
  return estimate(
    inputs.windowsByOrder.get(orderId) ?? [],
    inputs.meshCountByOrder.get(orderId) ?? 0,
    rates,
  );
}

/** Batch estimates for order IDs already scoped by an authorized caller. */
export async function workForOrders(
  trx: Kysely<DB>,
  orderIds: string[],
): Promise<Map<string, Work>> {
  if (orderIds.length === 0) return new Map();
  const inputs = await loadInstallationInputs(trx, orderIds);
  const rates = await readRules(trx);
  return new Map(orderIds.map((orderId) => [orderId, estimateOrder(orderId, inputs, rates)]));
}

export async function workFor(
  trx: Kysely<DB>,
  orderId: string,
  rates?: DurationRates,
): Promise<Work> {
  assertUuid(orderId, "Order id");
  const order = await trx
    .selectFrom("orders")
    .select("id")
    .where("id", "=", orderId)
    .where("stage", "=", "order")
    .executeTakeFirst();
  if (!order) throw new SchedulingOrderUnavailable("Order not found");
  const inputs = await loadInstallationInputs(trx, [orderId]);
  return estimateOrder(orderId, inputs, rates ?? await readRules(trx));
}

function sessionForMinute(minuteOfDay: number): Session {
  return minuteOfDay < PM_START_MINUTE ? "am" : "pm";
}

function nonstandardTime(minuteOfDay: number): { time?: string } {
  if (minuteOfDay === 11 * 60 || minuteOfDay === PM_START_MINUTE) return {};
  const hour = String(Math.floor(minuteOfDay / 60)).padStart(2, "0");
  const minute = String(minuteOfDay % 60).padStart(2, "0");
  return { time: `${hour}:${minute}` };
}

/**
 * Active bookings for one crew, inclusive of both Singapore calendar dates.
 * Work inputs are loaded in two batch queries for every booking rather than
 * per order. Legacy unassigned bookings count against the default crew unless
 * their work is Jason's existing-track hanging route.
 */
export async function jobsFor(
  trx: Kysely<DB>,
  crewId: string,
  from: string,
  through: string,
  excludeOrderId?: string,
): Promise<CapacityJob[]> {
  assertUuid(crewId, "Crew id");
  assertIsoDate(from, "From date");
  assertIsoDate(through, "Through date");
  if (excludeOrderId) assertUuid(excludeOrderId, "Excluded order id");

  let query = trx
    .selectFrom("fulfilment_arrangements as fa")
    .innerJoin("orders as o", "o.id", "fa.order_id")
    .select([
      "fa.order_id as orderId",
      "fa.duration_mins as durationMins",
      "fa.capacity_duration_mins as capacityDurationMins",
      "fa.address",
      "fa.installer_token as installerToken",
      "fa.installation_crew_id as installationCrewId",
      "o.order_reference as orderReference",
      "o.display_id as displayId",
      sql<string>`to_char((fa.scheduled_at at time zone 'Asia/Singapore'), 'YYYY-MM-DD')`.as("date"),
      sql<number>`(extract(hour from (fa.scheduled_at at time zone 'Asia/Singapore'))::int * 60 + extract(minute from (fa.scheduled_at at time zone 'Asia/Singapore'))::int)`.as("minuteOfDay"),
    ])
    .where("fa.cancelled_at", "is", null)
    .where(
      sql<boolean>`fa.scheduled_at >= (${from}::date::timestamp at time zone 'Asia/Singapore')
        and fa.scheduled_at < ((${through}::date + 1)::timestamp at time zone 'Asia/Singapore')`,
    );
  query = crewId === DEFAULT_CREW
    ? query.where((eb) => eb.or([
      eb("fa.installation_crew_id", "=", crewId),
      eb("fa.installation_crew_id", "is", null),
    ]))
    : query.where("fa.installation_crew_id", "=", crewId);
  if (excludeOrderId) query = query.where("fa.order_id", "!=", excludeOrderId);
  const rows = await query.execute();

  const orderIds = [...new Set(rows.map((row) => row.orderId))];
  const inputs = await loadInstallationInputs(trx, orderIds);
  const jobs: CapacityJob[] = [];
  for (const row of rows) {
    const work = estimateOrder(row.orderId, inputs, defaults);
    const effectiveCrewId = row.installationCrewId ??
      (work.route === "jason" ? null : DEFAULT_CREW);
    if (effectiveCrewId !== crewId) continue;

    const session = sessionForMinute(row.minuteOfDay);
    const lateMorningMinutes = session === "am"
      ? Math.max(0, row.minuteOfDay - LATEST_AM_START_MINUTE)
      : 0;
    const reservedMinutes = row.capacityDurationMins ?? Math.max(row.durationMins, work.minutes);
    const minutes = reservedMinutes + lateMorningMinutes;

    jobs.push({
      date: row.date,
      session,
      minutes,
      durationMinutes: row.durationMins,
      ...nonstandardTime(row.minuteOfDay),
      orderId: row.orderId,
      summary: work.summary,
      address: row.address,
      installerToken: row.installerToken,
      reference: primaryOrderIdentifier(row.orderReference, row.displayId),
    });
  }

  return jobs.sort((a, b) =>
    a.date === b.date
      ? a.session === b.session
        ? a.reference.localeCompare(b.reference)
        : a.session === "am"
          ? -1
          : 1
      : a.date.localeCompare(b.date),
  );
}

type CurrentArrangement = {
  date: string;
  session: Session;
  time?: string;
  version: string;
  durationMinutes: number;
  capacityMinutes: number;
};

async function loadCurrentArrangement(
  trx: Kysely<DB>,
  orderId: string,
  inputs: InstallationInputs,
): Promise<CurrentArrangement | null> {
  const row = await trx
    .selectFrom("fulfilment_arrangements")
    .select([
      "updated_at as updatedAt",
      "duration_mins as durationMinutes",
      "capacity_duration_mins as capacityMinutes",
      sql<string>`to_char((scheduled_at at time zone 'Asia/Singapore'), 'YYYY-MM-DD')`.as("date"),
      sql<number>`(extract(hour from (scheduled_at at time zone 'Asia/Singapore'))::int * 60 + extract(minute from (scheduled_at at time zone 'Asia/Singapore'))::int)`.as("minuteOfDay"),
    ])
    .where("order_id", "=", orderId)
    .where("cancelled_at", "is", null)
    .executeTakeFirst();
  if (!row) return null;
  return {
    date: row.date,
    session: sessionForMinute(row.minuteOfDay),
    ...nonstandardTime(row.minuteOfDay),
    version: row.updatedAt.toISOString(),
    durationMinutes: row.durationMinutes,
    capacityMinutes: row.capacityMinutes ?? Math.max(row.durationMinutes, estimateOrder(orderId, inputs, defaults).minutes),
  };
}

function offerResult(input: {
  work: Work;
  rules: Rules;
  booking: CurrentArrangement | null;
  start?: string | null;
  locked?: boolean;
  reason: string | null;
  slots?: Slot[];
}): CapacityOffer {
  return {
    work: input.work,
    slots: input.slots ?? [],
    start: input.start ?? null,
    end: input.start ? addDays(input.start, input.rules.windowDays - 1) : null,
    locked: input.locked ?? false,
    reason: input.reason,
    booking: input.booking,
    minimumDates: input.rules.minimumDates,
  };
}

/**
 * Capacity offer for one order and crew. The customer-notice filter remains
 * the authority for the effective minimum date and reschedule lock; this
 * function only generates candidates and lets that filter remove them.
 */
export async function getOffer(
  trx: Kysely<DB>,
  orderId: string,
  crewId: string,
): Promise<CapacityOffer> {
  assertUuid(crewId, "Crew id");
  const order = await loadOrderCore(trx, orderId);
  const inputs = await loadInstallationInputs(trx, [orderId]);
  const rules = await readRules(trx);
  const booking = await loadCurrentArrangement(trx, orderId, inputs);
  const estimate = estimateOrder(orderId, inputs, rules);
  const work = booking ? { ...estimate, minutes: booking.durationMinutes } : estimate;

  let reason: string | null = null;
  if (!canScheduleInstallation(order.currentStatus)) reason = "order_not_ready";
  else if (work.route === "none") reason = "no_installation_required";
  else if (work.route === "jason") reason = "jason_required";
  else if (!fulfilmentArrangementSchema.shape.duration_mins.safeParse(work.minutes).success) reason = "work_exceeds_booking_limit";
  else if (!order.siteAddress?.trim()) reason = "missing_address";
  else if (!order.customerMobile || !canonicalizePhone(order.customerMobile)) reason = "invalid_mobile";

  if (!reason) {
    const crew = await trx
      .selectFrom("installation_crews")
      .select("id")
      .where("id", "=", crewId)
      .where("active", "=", true)
      .executeTakeFirst();
    if (!crew) reason = "crew_unavailable";
  }

  let shipmentMinimum: string | null = null;
  if (!reason) {
    const shipments = await trx
      .selectFrom("order_shipments")
      .select([
        "not_needed",
        "overseas_freight_number",
        "overseas_freight_assigned_at",
      ])
      .where("order_id", "=", orderId)
      .execute();
    shipmentMinimum = shippingMinimum(shipments, rules.shippingDays);
    if (shipmentMinimum === null) reason = "shipping_pending";
  }
  const appointmentSource = orderInstallationAppointmentSource(orderId, trx);

  // Ask the notice policy for the effective minimum before capacity generation.
  // It re-reads the notice setting and current server-side appointment itself.
  const initialNotice = await filterCustomerInstallationCandidateDates(
    {
      candidateDates: [],
      appointmentSource,
      independentMinimumDate: shipmentMinimum,
    },
    trx,
  );

  const start = initialNotice.minimumDate;
  if (reason || initialNotice.rescheduleLocked) {
    return offerResult({
      work,
      rules,
      booking,
      start: reason ? null : start,
      locked: initialNotice.rescheduleLocked,
      reason: reason ?? "reschedule_locked",
    });
  }

  const through = addDays(start, rules.windowDays - 1);
  const shiftRows = await trx
    .selectFrom("installation_shifts")
    .select([
      "session",
      sql<string>`to_char("installation_shifts"."date", 'YYYY-MM-DD')`.as("date"),
    ])
    .where("crew_id", "=", crewId)
    .where("available", "=", true)
    .where(
      sql<boolean>`"installation_shifts"."date" >= ${start}::date and "installation_shifts"."date" <= ${through}::date`,
    )
    .execute();
  const available: Slot[] = shiftRows.flatMap((row) =>
    row.session === "am" || row.session === "pm"
      ? [{ date: row.date, session: row.session }]
      : [],
  );

  const jobs = await jobsFor(trx, crewId, start, through, orderId);
  const candidates = buildOffer(start, booking?.capacityMinutes ?? work.minutes, available, jobs, rules);
  const candidateDates = [...new Set(candidates.map((slot) => slot.date))];
  const notice = await filterCustomerInstallationCandidateDates(
    {
      candidateDates,
      appointmentSource,
      independentMinimumDate: shipmentMinimum,
    },
    trx,
  );
  const allowedDates = new Set(notice.availableDates);
  const slots = candidates.filter((slot) =>
    allowedDates.has(slot.date) &&
    !(booking && booking.date === slot.date && booking.session === slot.session),
  );

  const finalReason = notice.rescheduleLocked
    ? "reschedule_locked"
    : slots.length === 0
      ? "no_availability"
      : null;
  return offerResult({
    work,
    rules,
    booking,
    start: notice.minimumDate,
    locked: notice.rescheduleLocked,
    reason: finalReason,
    slots,
  });
}
