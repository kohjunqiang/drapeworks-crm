/**
 * Local-only reminder-work QA tooling; never imported by the application and
 * individually excluded from the application image via .dockerignore.
 *
 * Commands:
 *   seed                      — synthetic admin/ops profiles, reminder-work
 *                               configuration, leads and post-sales orders.
 *                               Existing fixture rows are preserved.
 *   use alan|jay|jason|ops    — atomically move the LOCAL_DEV_AUTH_BYPASS
 *                               is_presales_owner selector to that profile.
 *
 * Usage:
 *   DATABASE_URL=postgresql://127.0.0.1:55583/drapeworks_reminders_local \
 *     npx tsx scripts/qa-reminder-work-local.ts <command> [args]
 */
import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { Pool } from "pg";

import type {
  DB,
  FulfilmentStatus,
  LeadFunnelStage,
  LeadOutcome,
  ReminderWorkResponsibility,
} from "../src/lib/db/schema";
import { mobileKey } from "../src/lib/customers/identity-key";

const REQUIRED_DATABASE_URL =
  "postgresql://127.0.0.1:55583/drapeworks_reminders_local";
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("Pass the isolated local DATABASE_URL explicitly");
}
const target = new URL(connectionString);
if (
  target.protocol !== "postgresql:" ||
  target.hostname !== "127.0.0.1" ||
  target.port !== "55583" ||
  target.pathname !== "/drapeworks_reminders_local" ||
  target.username !== "" ||
  target.password !== "" ||
  target.search !== "" ||
  target.hash !== ""
) {
  throw new Error(
    `Refusing non-test destination — expected exactly ${REQUIRED_DATABASE_URL}`,
  );
}

const db = new Kysely<DB>({
  dialect: new PostgresDialect({
    pool: new Pool({ connectionString, ssl: false, max: 1 }),
  }),
});

type FixtureTrx = Transaction<DB>;

const id = (n: number) =>
  `ee220000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);
const sgDate = (offsetDays: number) =>
  new Date(Date.now() + (8 + offsetDays * 24) * 3_600_000)
    .toISOString()
    .slice(0, 10);
const sgInstant = (offsetDays: number, hourSingapore: number) =>
  new Date(
    `${sgDate(offsetDays)}T${String(hourSingapore).padStart(2, "0")}:00:00+08:00`,
  );

const PROFILES = {
  alan: { key: 1, email: "rwqa-alan@example.test", name: "Alan Test", role: "admin" },
  jay: { key: 2, email: "rwqa-jay@example.test", name: "Jay Test", role: "admin" },
  jason: { key: 3, email: "rwqa-jason@example.test", name: "Jason Test", role: "admin" },
  ops: { key: 4, email: "rwqa-ops@example.test", name: "Ops Test", role: "ops" },
} as const;

type FixtureRole = keyof typeof PROFILES;
type FixtureProfile = (typeof PROFILES)[FixtureRole];

const MANUAL_VENDOR_SEND_NOTE = "Purchase orders manually sent to vendor";
const ORDER_MISSING_DEPOSIT_DATE = id(201);
const ORDER_WORKED = id(202);
const DEPOSIT_EVENT_WORKED = id(313);

function profileId(profile: FixtureProfile): string {
  return id(profile.key);
}

async function existingIds(
  trx: FixtureTrx,
  table:
    | "profiles"
    | "customers"
    | "leads"
    | "appointments"
    | "appointment_events"
    | "curtain_series"
    | "curtain_types"
    | "orders"
    | "rooms"
    | "windows"
    | "order_status_events"
    | "manufacture_pos"
    | "reminder_work_order_deposit_dates"
    | "reminder_work_evidence",
  ids: string[],
): Promise<Set<string>> {
  return new Set(
    (
      await trx.selectFrom(table).select("id").where("id", "in", ids).execute()
    ).map((row) => row.id),
  );
}

async function seedProfiles(trx: FixtureTrx): Promise<void> {
  const rows = (Object.keys(PROFILES) as FixtureRole[]).map((role) => ({
    fixtureRole: role,
    ...PROFILES[role],
  }));

  await sql`alter table public.profiles disable trigger profiles_guard_role_update`.execute(trx);
  try {
    for (const profile of rows) {
      await sql`
        insert into auth.users (id, email, raw_user_meta_data)
        values (
          ${id(profile.key)}::uuid,
          ${profile.email},
          jsonb_build_object('full_name', ${profile.name}::text)
        )
        on conflict (id) do nothing
      `.execute(trx);

      const existing = await trx
        .selectFrom("profiles")
        .select("id")
        .where("id", "=", id(profile.key))
        .executeTakeFirst();
      if (existing) {
        await trx
          .updateTable("profiles")
          .set({
            email: profile.email,
            full_name: profile.name,
            role: profile.role,
            is_active: true,
            is_presales_owner: false,
          })
          .where("id", "=", id(profile.key))
          .execute();
      } else {
        await trx
          .insertInto("profiles")
          .values({
            id: id(profile.key),
            email: profile.email,
            full_name: profile.name,
            role: profile.role,
            is_active: true,
            is_presales_owner: false,
          })
          .execute();
      }
    }
  } finally {
    await sql`alter table public.profiles enable trigger profiles_guard_role_update`.execute(trx);
  }

  await trx
    .updateTable("profiles")
    .set({ is_presales_owner: false })
    .where("is_presales_owner", "=", true)
    .execute();
  const selected = await trx
    .updateTable("profiles")
    .set({ is_presales_owner: true })
    .where("id", "=", profileId(PROFILES.alan))
    .executeTakeFirst();
  if (Number(selected.numUpdatedRows ?? 0) !== 1) {
    throw new Error("Could not select Alan Test as the initial bypass profile");
  }
}

async function seedReminderWorkConfig(trx: FixtureTrx): Promise<void> {
  const jasonId = profileId(PROFILES.jason);
  await trx
    .updateTable("reminder_work_milestone_defs")
    .set({ replacement_enabled: true, updated_by: jasonId })
    .execute();

  await sql`
    insert into public.reminder_work_settings (
      singleton, pilot_enabled, escalation_recipient_profile_id, version, updated_by
    ) values (true, false, ${jasonId}::uuid, 0, ${jasonId}::uuid)
    on conflict (singleton) do update set
      pilot_enabled = false,
      escalation_recipient_profile_id = excluded.escalation_recipient_profile_id,
      updated_by = excluded.updated_by
  `.execute(trx);

  const desired: Array<[FixtureProfile, ReminderWorkResponsibility]> = [
    [PROFILES.jay, "lead_intake"],
    [PROFILES.alan, "consultation_sales"],
    [PROFILES.jay, "vendor_management"],
    [PROFILES.jay, "logistics"],
    [PROFILES.jason, "logistics"],
    [PROFILES.jason, "installation"],
    [PROFILES.jason, "final_collection"],
  ];
  const desiredKeys = new Set(
    desired.map(([profile, responsibility]) => `${profileId(profile)}|${responsibility}`),
  );
  for (const [profile, responsibility] of desired) {
    await sql`
      insert into public.reminder_work_profile_responsibilities (
        profile_id, responsibility, is_active, created_by
      ) values (
        ${profileId(profile)}::uuid,
        ${responsibility}::public.reminder_work_responsibility,
        true,
        ${jasonId}::uuid
      )
      on conflict (profile_id, responsibility) do update set
        is_active = true,
        deactivated_by = null,
        deactivated_at = null
    `.execute(trx);
  }

  const fixtureProfileIds = Object.values(PROFILES).map(profileId);
  const existingCoverage = await trx
    .selectFrom("reminder_work_profile_responsibilities")
    .select(["id", "profile_id", "responsibility", "is_active"])
    .where("profile_id", "in", fixtureProfileIds)
    .execute();
  for (const row of existingCoverage) {
    if (!row.is_active || desiredKeys.has(`${row.profile_id}|${row.responsibility}`)) {
      continue;
    }
    await trx
      .updateTable("reminder_work_profile_responsibilities")
      .set({
        is_active: false,
        deactivated_by: jasonId,
        deactivated_at: new Date(),
      })
      .where("id", "=", row.id)
      .execute();
  }
}

async function seedLeads(trx: FixtureTrx): Promise<void> {
  const leads: Array<{
    key: number;
    customerKey: number;
    mobile: string;
    ref: string;
    name: string;
    stage: LeadFunnelStage;
    outcome: LeadOutcome | null;
    dateOffset: number | null;
  }> = [
    {
      key: 101,
      customerKey: 11,
      mobile: "91000011",
      ref: "RWQA-L01",
      name: "RWQA Booked Tomorrow",
      stage: "Attend Appointment",
      outcome: "Appointment Booked",
      dateOffset: 1,
    },
    {
      key: 102,
      customerKey: 12,
      mobile: "91000012",
      ref: "RWQA-L02",
      name: "RWQA Consulted Four Days Ago",
      stage: "Decision Pending",
      outcome: null,
      dateOffset: null,
    },
    {
      key: 103,
      customerKey: 13,
      mobile: "91000013",
      ref: "RWQA-L03",
      name: "RWQA Dated Intake Lead",
      stage: "Qualify Lead",
      outcome: null,
      dateOffset: 0,
    },
  ];

  const existingCustomers = await existingIds(
    trx,
    "customers",
    leads.map((lead) => id(lead.customerKey)),
  );
  for (const lead of leads.filter((row) => !existingCustomers.has(id(row.customerKey)))) {
    await trx
      .insertInto("customers")
      .values({
        id: id(lead.customerKey),
        name: lead.name,
        mobile: lead.mobile,
        mobile_key: mobileKey(lead.mobile),
        created_by: profileId(PROFILES.alan),
      })
      .execute();
  }

  const existingLeads = await existingIds(
    trx,
    "leads",
    leads.map((lead) => id(lead.key)),
  );
  for (const lead of leads.filter((row) => !existingLeads.has(id(row.key)))) {
    await trx
      .insertInto("leads")
      .values({
        id: id(lead.key),
        lead_ref: lead.ref,
        contact_channel: "Telegram",
        source: "Other",
        inbound_outbound: "Inbound",
        primary_product: "Curtains",
        customer_id: id(lead.customerKey),
        cycle: 1,
        funnel_stage: lead.stage,
        lead_status: "Active",
        last_outcome: lead.outcome,
        next_action_date: lead.dateOffset === null ? null : sgDate(lead.dateOffset),
        owner_id: profileId(PROFILES.alan),
        assigned_consultant_id: profileId(PROFILES.alan),
        first_initiated_at: hoursAgo(24 * 30),
      })
      .execute();
  }

  const appointments = [
    {
      key: 111,
      leadKey: 101,
      customerKey: 11,
      status: "scheduled" as const,
      scheduledAt: sgInstant(1, 10),
      eventKeys: [{ key: 121, type: "booked" as const, at: hoursAgo(30) }],
    },
    {
      key: 112,
      leadKey: 102,
      customerKey: 12,
      status: "completed" as const,
      scheduledAt: sgInstant(-4, 14),
      eventKeys: [
        { key: 122, type: "booked" as const, at: hoursAgo(24 * 9) },
        { key: 123, type: "completed" as const, at: sgInstant(-4, 14) },
      ],
    },
  ];
  const existingAppointments = await existingIds(
    trx,
    "appointments",
    appointments.map((appointment) => id(appointment.key)),
  );
  for (const appointment of appointments.filter((row) => !existingAppointments.has(id(row.key)))) {
    await trx
      .insertInto("appointments")
      .values({
        id: id(appointment.key),
        lead_id: id(appointment.leadKey),
        customer_id: id(appointment.customerKey),
        cycle: 1,
        scheduled_at: appointment.scheduledAt,
        duration_mins: 90,
        development: "RWQA Residences",
        address: "1 Reminder Work Way",
        status: appointment.status,
        google_sync_state: "failed",
        google_sync_error: "Synthetic local fixture; calendar sync intentionally not attempted.",
        created_by: profileId(PROFILES.alan),
      })
      .execute();
  }

  const eventRows = appointments.flatMap((appointment) =>
    appointment.eventKeys.map((event) => ({
      ...event,
      appointmentKey: appointment.key,
      leadKey: appointment.leadKey,
      scheduledAt: appointment.scheduledAt,
    })),
  );
  const existingEvents = await existingIds(
    trx,
    "appointment_events",
    eventRows.map((event) => id(event.key)),
  );
  for (const event of eventRows.filter((row) => !existingEvents.has(id(row.key)))) {
    await trx
      .insertInto("appointment_events")
      .values({
        id: id(event.key),
        appointment_id: id(event.appointmentKey),
        lead_id: id(event.leadKey),
        cycle: 1,
        event_type: event.type,
        occurred_at: event.at,
        scheduled_at: event.scheduledAt,
        created_by: profileId(PROFILES.alan),
        is_backfilled: true,
      })
      .execute();
  }
}

async function seedOrderShells(trx: FixtureTrx): Promise<void> {
  const orderCustomers = [
    { key: 21, name: "RWQA Deposit Date Missing", mobile: "91000021" },
    { key: 22, name: "RWQA Vendor And Logistics", mobile: "91000022" },
  ];
  const existingCustomers = await existingIds(
    trx,
    "customers",
    orderCustomers.map((customer) => id(customer.key)),
  );
  for (const customer of orderCustomers.filter((row) => !existingCustomers.has(id(row.key)))) {
    await trx
      .insertInto("customers")
      .values({
        id: id(customer.key),
        name: customer.name,
        mobile: customer.mobile,
        mobile_key: mobileKey(customer.mobile),
        created_by: profileId(PROFILES.alan),
      })
      .execute();
  }

  const existingSeries = await existingIds(trx, "curtain_series", [id(129)]);
  if (!existingSeries.has(id(129))) {
    await trx
      .insertInto("curtain_series")
      .values({
        id: id(129),
        name: "RWQA Synthetic Blinds",
        product_line: "blind",
        calc_method: "by_width",
        cost_rmb_cents: 4_000,
        sale_sgd_cents: 8_000,
        is_active: true,
        created_by: profileId(PROFILES.jason),
      })
      .execute();
  }
  const existingTypes = await existingIds(trx, "curtain_types", [id(130)]);
  if (!existingTypes.has(id(130))) {
    await trx
      .insertInto("curtain_types")
      .values({
        id: id(130),
        label: "RWQA Synthetic Blind",
        category: null,
        series_id: id(129),
        series_index: 1,
        status: "Active",
        created_by: profileId(PROFILES.jason),
      })
      .execute();
  }

  const orders = [
    {
      key: 201,
      customerKey: 21,
      note: "RWQA deposit episode awaiting explicit actual receipt date",
      price: 420_000,
      deposit: 120_000,
      createdAt: hoursAgo(24 * 4),
    },
    {
      key: 202,
      customerKey: 22,
      note: "RWQA vendor-check and logistics handoff sequence",
      price: 520_000,
      deposit: 150_000,
      createdAt: hoursAgo(24 * 10),
    },
  ];
  const existingOrders = await existingIds(
    trx,
    "orders",
    orders.map((order) => id(order.key)),
  );
  for (const order of orders.filter((row) => !existingOrders.has(id(row.key)))) {
    await trx
      .insertInto("orders")
      .values({
        id: id(order.key),
        customer_id: id(order.customerKey),
        consultant_id: profileId(PROFILES.alan),
        development: "RWQA Residences",
        site_address: "1 Reminder Work Way",
        property_type: "HDB",
        unit_type: "4-room",
        price_quoted_cents: order.price,
        deposit_cents: order.deposit,
        freight_mode: "sea",
        channel: "standard",
        general_notes: order.note,
        is_draft: false,
        product_line: "curtain",
        mesh_po_enabled: false,
        created_at: order.createdAt,
        display_id: "",
        seq_year: 0,
        seq_num: 0,
      })
      .execute();
  }

  const rooms = [
    { key: 211, orderKey: 201, windowKey: 221 },
    { key: 212, orderKey: 202, windowKey: 222 },
  ];
  const existingRooms = await existingIds(
    trx,
    "rooms",
    rooms.map((room) => id(room.key)),
  );
  for (const room of rooms.filter((row) => !existingRooms.has(id(row.key)))) {
    await trx
      .insertInto("rooms")
      .values({
        id: id(room.key),
        order_id: id(room.orderKey),
        type: "Living Room",
        label: "Living",
        position: 0,
      })
      .execute();
  }
  const existingWindows = await existingIds(
    trx,
    "windows",
    rooms.map((room) => id(room.windowKey)),
  );
  for (const room of rooms.filter((row) => !existingWindows.has(id(row.windowKey)))) {
    await trx
      .insertInto("windows")
      .values({
        id: id(room.windowKey),
        room_id: id(room.key),
        position: 0,
        label: "Synthetic blind window",
        width_cm: 120,
        height_cm: 140,
        draw: "Single Left",
        blind_type_id: id(130),
      })
      .execute();
  }
}

async function seedOrderWork(trx: FixtureTrx): Promise<void> {
  const events: Array<{
    key: number;
    orderKey: number;
    status: FulfilmentStatus;
    at: Date;
    note: string;
    createdBy: FixtureProfile;
  }> = [
    {
      key: 301,
      orderKey: 201,
      status: "order_recorded",
      at: hoursAgo(24 * 4),
      note: "RWQA order recorded",
      createdBy: PROFILES.alan,
    },
    {
      key: 302,
      orderKey: 201,
      status: "quotation_sent",
      at: hoursAgo(24 * 3 + 2),
      note: "RWQA quotation sent",
      createdBy: PROFILES.alan,
    },
    {
      key: 303,
      orderKey: 201,
      status: "deposit_received",
      at: hoursAgo(24 * 2),
      note: "RWQA deposit status recorded; explicit actual date intentionally absent",
      createdBy: PROFILES.alan,
    },
    {
      key: 311,
      orderKey: 202,
      status: "order_recorded",
      at: hoursAgo(24 * 10),
      note: "RWQA order recorded",
      createdBy: PROFILES.alan,
    },
    {
      key: 312,
      orderKey: 202,
      status: "quotation_sent",
      at: hoursAgo(24 * 9 + 12),
      note: "RWQA quotation sent",
      createdBy: PROFILES.alan,
    },
    {
      key: 313,
      orderKey: 202,
      status: "deposit_received",
      at: hoursAgo(24 * 8),
      note: "RWQA deposit status recorded",
      createdBy: PROFILES.alan,
    },
    {
      key: 314,
      orderKey: 202,
      status: "po_ready",
      at: hoursAgo(24 * 7 + 8),
      note: "RWQA purchase order generated",
      createdBy: PROFILES.jason,
    },
    {
      key: 315,
      orderKey: 202,
      status: "sent_to_vendor",
      at: hoursAgo(24 * 7),
      note: MANUAL_VENDOR_SEND_NOTE,
      createdBy: PROFILES.jay,
    },
  ];
  const existingEvents = await existingIds(
    trx,
    "order_status_events",
    events.map((event) => id(event.key)),
  );
  for (const event of events.filter((row) => !existingEvents.has(id(row.key)))) {
    await trx
      .insertInto("order_status_events")
      .values({
        id: id(event.key),
        order_id: id(event.orderKey),
        status: event.status,
        note: event.note,
        created_by: profileId(event.createdBy),
        created_at: event.at,
      })
      .execute();
  }

  await sql`
    insert into public.order_payments (
      id, order_id, kind, amount_cents, received_on, source, state, recorded_by, created_at
    ) values
      (
        ${id(401)}::uuid, ${ORDER_MISSING_DEPOSIT_DATE}::uuid, 'deposit', 120000,
        ${sgDate(-2)}::date, 'crm_recorded', 'linked', ${profileId(PROFILES.alan)}::uuid,
        ${hoursAgo(24 * 2)}::timestamptz
      ),
      (
        ${id(402)}::uuid, ${ORDER_WORKED}::uuid, 'deposit', 150000,
        ${sgDate(-8)}::date, 'crm_recorded', 'linked', ${profileId(PROFILES.alan)}::uuid,
        ${hoursAgo(24 * 8)}::timestamptz
      )
    on conflict (id) do nothing
  `.execute(trx);

  const existingPos = await existingIds(trx, "manufacture_pos", [id(411)]);
  if (!existingPos.has(id(411))) {
    await trx
      .insertInto("manufacture_pos")
      .values({
        id: id(411),
        order_id: ORDER_WORKED,
        po_number: "RWQA-PO-0001",
        storage_path: "rwqa/reminder-work/RWQA-PO-0001.pdf",
        category: "blind",
        notes: "Synthetic local PO metadata; no file is uploaded.",
        generated_by: profileId(PROFILES.jason),
        generated_at: hoursAgo(24 * 7 + 8),
      })
      .execute();
  }

  const shipmentExists = await trx
    .selectFrom("order_shipments")
    .select("category")
    .where("order_id", "=", ORDER_WORKED)
    .where("category", "=", "blinds")
    .executeTakeFirst();
  if (!shipmentExists) {
    await trx
      .insertInto("order_shipments")
      .values({
        order_id: ORDER_WORKED,
        category: "blinds",
        local_delivery_number: "RWQA-LOCAL-202",
        overseas_freight_number: "RWQA-FREIGHT-202",
        overseas_freight_assigned_at: hoursAgo(2),
        not_needed: false,
        source: "derived",
      })
      .execute();
  }

  const existingDepositDates = await existingIds(
    trx,
    "reminder_work_order_deposit_dates",
    [id(421)],
  );
  if (!existingDepositDates.has(id(421))) {
    await trx
      .insertInto("reminder_work_order_deposit_dates")
      .values({
        id: id(421),
        order_id: ORDER_WORKED,
        order_payment_id: id(402),
        episode_key: DEPOSIT_EVENT_WORKED,
        actual_received_on: sgDate(-8),
        recorded_by: profileId(PROFILES.alan),
        created_at: hoursAgo(24 * 8 - 1),
      })
      .execute();
  }

  const existingEvidence = await existingIds(trx, "reminder_work_evidence", [id(431)]);
  if (!existingEvidence.has(id(431))) {
    await trx
      .insertInto("reminder_work_evidence")
      .values({
        id: id(431),
        entity_kind: "order",
        entity_id: ORDER_WORKED,
        episode_key: DEPOSIT_EVENT_WORKED,
        milestone: "deposit_po_handover",
        evidence_kind: "po_handed_over",
        actor_id: profileId(PROFILES.alan),
        occurred_at: hoursAgo(24 * 7 + 4),
        note: "RWQA PO handed to vendor management",
        handover_to_profile_id: profileId(PROFILES.jay),
        handover_to_shared_queue: false,
      })
      .execute();
  }
}

async function seed() {
  await db.transaction().execute(async (trx) => {
    await seedProfiles(trx);
    await seedReminderWorkConfig(trx);
    await seedLeads(trx);
    await seedOrderShells(trx);
    await seedOrderWork(trx);
  });

  console.log(
    [
      "RWQA reminder-work fixture seeded.",
      "  profiles: Alan Test (initial bypass), Jay Test, Jason Test, Ops Test",
      "  config: all 11 milestones enabled, pilot off, escalation recipient Jason Test",
      "  coverage: lead intake Jay; consultation/sales Alan; vendor Jay; logistics Jay+Jason; installation/final Jason",
      "  leads: RWQA-L01 booked tomorrow, RWQA-L02 completed 4 days ago, RWQA-L03 dated intake lead",
      "  orders: one deposit-stage order missing its explicit actual deposit date;",
      "          one 8-day deposit episode with PO handover + manual vendor send, open vendor check,",
      "          and a required blinds shipment ready for departure capture",
      `Next: DATABASE_URL=${REQUIRED_DATABASE_URL} npx tsx scripts/qa-reminder-work-local.ts use alan|jay|jason|ops`,
    ].join("\n"),
  );
}

async function switchProfile(role: FixtureRole) {
  const profile = PROFILES[role];
  await db.transaction().execute(async (trx) => {
    const targetProfile = await trx
      .selectFrom("profiles")
      .select(["id", "email"])
      .where("id", "=", profileId(profile))
      .executeTakeFirst();
    if (!targetProfile?.email.endsWith("@example.test")) {
      throw new Error("Target is not a synthetic RWQA fixture profile; refusing");
    }
    await trx
      .updateTable("profiles")
      .set({ is_presales_owner: false })
      .where("is_presales_owner", "=", true)
      .execute();
    const changed = await trx
      .updateTable("profiles")
      .set({ is_presales_owner: true })
      .where("id", "=", targetProfile.id)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows ?? 0) !== 1) {
      throw new Error("Expected exactly one profile update");
    }
  });
  console.log(
    `Bypass profile is now ${profile.name} — restart the dev server if it is already running.`,
  );
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "seed":
      if (args.length !== 0) throw new Error("seed takes no arguments");
      await seed();
      break;
    case "use":
      if (
        args.length !== 1 ||
        !["alan", "jay", "jason", "ops"].includes(args[0] ?? "")
      ) {
        throw new Error("use alan|jay|jason|ops");
      }
      await switchProfile(args[0] as FixtureRole);
      break;
    default:
      throw new Error("Commands: seed | use alan|jay|jason|ops");
  }
}

main()
  .catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : "qa-reminder-work-local failed",
    );
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
