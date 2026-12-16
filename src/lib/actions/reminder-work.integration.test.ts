// Focused real-Postgres race check for reminder-work ownership. Disposable
// local cluster only; run explicitly with:
//   REMINDER_WORK_TEST_DATABASE_URL=postgresql://127.0.0.1:55583/drapeworks_reminders_local \
//     npx vitest run src/lib/actions/reminder-work.integration.test.ts
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  requireSession: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: mocks.requireRole,
  requireSession: mocks.requireSession,
}));

import { db } from "@/lib/db/kysely";
import { addDays, todayInSingapore } from "@/lib/leads/sg-date";
import { loadReminderWorkReadModel } from "@/lib/reminders/work-load";

import { claimReminderWorkTask } from "./reminder-work";

const url = process.env.REMINDER_WORK_TEST_DATABASE_URL;
const REQUIRED_DATABASE_URL =
  "postgresql://127.0.0.1:55583/drapeworks_reminders_local";

const id = (n: number) =>
  `ee330000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jayId = id(1);
const jasonId = id(2);
const customerId = id(20);
const orderId = id(30);
const depositEventId = id(41);
const paymentId = id(51);
const activationAuditIds = [id(60), id(61), id(62)];
const profileIds = [jayId, jasonId];

function assertGuardedLocalDatabase(raw: string): void {
  const parsed = new URL(raw);
  if (
    parsed.protocol !== "postgresql:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port !== "55583" ||
    parsed.pathname !== "/drapeworks_reminders_local" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(
      `Refusing non-test destination — expected exactly ${REQUIRED_DATABASE_URL}`,
    );
  }
}

function sessionFor(profileId: string, name: string) {
  const email = `${name.toLowerCase()}-rwclaim@example.test`;
  return {
    user: { id: profileId, email },
    profile: {
      id: profileId,
      email,
      full_name: name,
      role: "admin" as const,
      is_active: true,
    },
  };
}

async function cleanupFixture(): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`select set_config('app.allow_locked_order_delete','on',true)`.execute(trx);
    await sql`
      delete from public.reminder_work_task_reads
       where task_state_id in (
         select id from public.reminder_work_task_states where entity_id = ${orderId}::uuid
       )
    `.execute(trx);
    await sql`delete from public.reminder_work_task_states where entity_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.reminder_work_streams where entity_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.reminder_work_evidence where entity_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.reminder_work_audit_events where entity_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.reminder_work_audit_events where id = any(${activationAuditIds}::uuid[])`.execute(trx);
    await sql`delete from public.reminder_work_order_deposit_dates where order_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.reminder_work_shipment_departures where order_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.reminder_work_profile_responsibilities where profile_id = any(${profileIds}::uuid[])`.execute(trx);
    await sql`delete from public.order_payments where order_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.order_shipments where order_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.order_status_events where order_id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.orders where id = ${orderId}::uuid`.execute(trx);
    await sql`delete from public.customers where id = ${customerId}::uuid`.execute(trx);
    await sql`delete from auth.users where id = any(${profileIds}::uuid[])`.execute(trx);
  });
}

type SettingsSnapshot = {
  pilot_enabled: boolean;
  escalation_recipient_profile_id: string | null;
  version: number;
  updated_by: string | null;
};

type MilestoneSnapshot = {
  milestone: string;
  replacement_enabled: boolean;
  updated_by: string | null;
};

let settingsBefore: SettingsSnapshot | null = null;
let milestonesBefore: MilestoneSnapshot[] = [];
let settingsVersion = 0;

function restorableConfigProfileId(profileId: string | null): string | null {
  return profileId !== null && profileIds.includes(profileId) ? null : profileId;
}

async function snapshotConfig(): Promise<void> {
  const settings = (await sql<SettingsSnapshot>`
    select pilot_enabled, escalation_recipient_profile_id, version, updated_by
      from public.reminder_work_settings
     where singleton = true
  `.execute(db)).rows[0] ?? null;
  if (!settings) throw new Error("Reminder-work settings row is missing");
  settingsBefore = {
    ...settings,
    escalation_recipient_profile_id: restorableConfigProfileId(
      settings.escalation_recipient_profile_id,
    ),
    updated_by: restorableConfigProfileId(settings.updated_by),
  };
  milestonesBefore = (await sql<MilestoneSnapshot>`
    select milestone::text as milestone, replacement_enabled, updated_by
      from public.reminder_work_milestone_defs
  `.execute(db)).rows.map((row) => ({
    ...row,
    updated_by: restorableConfigProfileId(row.updated_by),
  }));
}

async function seedFixture(): Promise<void> {
  for (const [profileId, name] of [
    [jayId, "Jay"],
    [jasonId, "Jason"],
  ] as const) {
    const email = `${name.toLowerCase()}-rwclaim@example.test`;
    await sql`
      insert into auth.users (id, email, raw_user_meta_data)
      values (${profileId}::uuid, ${email}, jsonb_build_object('full_name', ${`${name} RW Claim`}::text))
      on conflict (id) do nothing
    `.execute(db);
    await sql`delete from public.profiles where id = ${profileId}::uuid`.execute(db);
    await sql`
      insert into public.profiles (id, email, full_name, role, is_active, is_presales_owner)
      values (${profileId}::uuid, ${email}, ${`${name} RW Claim`}, 'admin', true, false)
    `.execute(db);
    await sql`
      insert into public.reminder_work_profile_responsibilities (profile_id, responsibility, is_active, created_by)
      values (${profileId}::uuid, 'logistics', true, ${profileId}::uuid)
      on conflict (profile_id, responsibility) do update set
        is_active = true,
        deactivated_by = null,
        deactivated_at = null
    `.execute(db);
  }

  await sql`
    insert into public.customers (id, name, mobile, mobile_key, created_by)
    values (${customerId}::uuid, 'RW Claim Customer', '92000001', '92000001', ${jayId}::uuid)
  `.execute(db);
  await sql`
    insert into public.orders (
      id, customer_id, consultant_id, development, site_address, property_type, unit_type,
      price_quoted_cents, deposit_cents, freight_mode, channel, is_draft, product_line,
      mesh_po_enabled, display_id, seq_year, seq_num
    ) values (
      ${orderId}::uuid, ${customerId}::uuid, ${jayId}::uuid, 'RW Claim Estate', '1 Claim Way',
      'HDB', '4-room', 300000, 100000, 'sea', 'standard', false, 'curtain', false, '', 0, 0
    )
  `.execute(db);

  const events = [
    { key: 40, status: "order_recorded", hoursAgo: 240 },
    { key: 42, status: "quotation_sent", hoursAgo: 238 },
    { key: 41, status: "deposit_received", hoursAgo: 192 },
  ] as const;
  for (const event of events) {
    await sql`
      insert into public.order_status_events (id, order_id, status, note, created_by, created_at)
      values (
        ${id(event.key)}::uuid, ${orderId}::uuid, ${event.status}::public.fulfilment_status,
        'RW claim fixture', ${jayId}::uuid, now() - (${event.hoursAgo}::text || ' hours')::interval
      )
    `.execute(db);
  }

  const depositDate = addDays(todayInSingapore(), -8);
  await sql`
    insert into public.order_payments (
      id, order_id, kind, amount_cents, received_on, source, state, recorded_by
    ) values (
      ${paymentId}::uuid, ${orderId}::uuid, 'deposit', 100000, ${depositDate}::date,
      'crm_recorded', 'linked', ${jayId}::uuid
    )
  `.execute(db);
  await sql`
    insert into public.reminder_work_order_deposit_dates (
      order_id, order_payment_id, episode_key, actual_received_on, recorded_by
    ) values (
      ${orderId}::uuid, ${paymentId}::uuid, ${depositEventId}::text,
      ${depositDate}::date, ${jayId}::uuid
    )
  `.execute(db);

  await sql`
    insert into public.reminder_work_audit_events (
      id, event_kind, subject_key, actor_id, occurred_at, "after", dedupe_key
    ) values
      (
        ${activationAuditIds[0]}::uuid, 'settings_changed', 'reminder_work_settings', ${jayId}::uuid,
        now() - interval '300 hours', jsonb_build_object('pilotEnabled', true), 'rw-claim-first-activation'
      ),
      (
        ${activationAuditIds[1]}::uuid, 'settings_changed', 'reminder_work_settings', ${jayId}::uuid,
        now() - interval '100 hours', jsonb_build_object('pilotEnabled', false), 'rw-claim-pause'
      ),
      (
        ${activationAuditIds[2]}::uuid, 'settings_changed', 'reminder_work_settings', ${jayId}::uuid,
        now() - interval '90 hours', jsonb_build_object('pilotEnabled', true), 'rw-claim-resume'
      )
  `.execute(db);

  await sql`
    update public.reminder_work_milestone_defs
       set replacement_enabled = (milestone in ('shipping_arrangement', 'shipping_handover')),
           updated_by = ${jayId}::uuid
  `.execute(db);
  await sql`
    update public.reminder_work_settings
       set pilot_enabled = true,
           escalation_recipient_profile_id = null,
           version = version + 1,
           updated_by = ${jayId}::uuid
     where singleton = true
  `.execute(db);
  const settings = await db
    .selectFrom("reminder_work_settings")
    .select("version")
    .where("singleton", "=", true)
    .executeTakeFirstOrThrow();
  settingsVersion = settings.version;
}

async function restoreConfig(): Promise<void> {
  for (const row of milestonesBefore) {
    await sql`
      update public.reminder_work_milestone_defs
         set replacement_enabled = ${row.replacement_enabled},
             updated_by = ${row.updated_by}::uuid
       where milestone = ${row.milestone}::public.reminder_work_milestone
    `.execute(db);
  }
  if (settingsBefore) {
    await sql`
      update public.reminder_work_settings
         set pilot_enabled = ${settingsBefore.pilot_enabled},
             escalation_recipient_profile_id = ${settingsBefore.escalation_recipient_profile_id}::uuid,
             version = ${settingsBefore.version},
             updated_by = ${settingsBefore.updated_by}::uuid
       where singleton = true
    `.execute(db);
  }
}

describe.skipIf(!url)("reminder-work competing claims against real Postgres", () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    assertGuardedLocalDatabase(url!);
    process.env.DATABASE_URL = url;
    await snapshotConfig();
    await cleanupFixture();
    await seedFixture();
  }, 60_000);

  afterAll(async () => {
    try {
      await restoreConfig();
    } finally {
      try {
        await cleanupFixture();
      } finally {
        await db.destroy();
        if (originalDatabaseUrl === undefined) {
          delete process.env.DATABASE_URL;
        } else {
          process.env.DATABASE_URL = originalDatabaseUrl;
        }
      }
    }
  }, 60_000);

  it("persists the first activation anchor through a pause and reactivation", async () => {
    const [loaded, audit] = await Promise.all([
      loadReminderWorkReadModel(db, {
        session: sessionFor(jayId, "Jay"),
      }),
      sql<{ occurred_at: Date }>`
        select occurred_at
          from public.reminder_work_audit_events
         where id = ${activationAuditIds[0]}::uuid
      `.execute(db),
    ]);
    expect(loaded?.work.launch).toMatchObject({
      firstActivationAt: new Date(audit.rows[0].occurred_at).toISOString(),
      basis: "recorded_activation",
    });
  });

  it("commits exactly one of two concurrent claims for sibling shared stream tasks", async () => {
    await db
      .insertInto("reminder_work_streams")
      .values({
        entity_kind: "order",
        entity_id: orderId,
        episode_key: depositEventId,
        responsibility: "logistics",
        assignment_mode: "shared",
        assignee_profile_id: null,
        ownership_version: 1,
      })
      .execute();
    const arrangementKey = `order|${orderId}|${depositEventId}|shipping_arrangement`;
    const handoverKey = `order|${orderId}|${depositEventId}|shipping_handover`;
    const inputFor = (stateKey: string) => ({
      stateKey,
      expectedTaskVersion: 0,
      expectedStreamVersion: 1,
      settingsVersion,
    });
    mocks.requireSession
      .mockImplementationOnce(async () => sessionFor(jayId, "Jay"))
      .mockImplementationOnce(async () => sessionFor(jasonId, "Jason"));

    const [arrangementResult, handoverResult] = await Promise.all([
      claimReminderWorkTask(inputFor(arrangementKey)),
      claimReminderWorkTask(inputFor(handoverKey)),
    ]);
    const results = [arrangementResult, handoverResult];
    expect(results.filter((result) => result.ok)).toHaveLength(1);

    const loser = results.find((result) => !result.ok);
    expect(loser).toMatchObject({
      ok: false,
      code: "stale",
      currentStreamVersion: 2,
    });
    expect(results.find((result) => result.ok)).toMatchObject({
      ok: true,
      taskVersion: 1,
      streamVersion: 2,
    });

    const arrangementWon = arrangementResult.ok;
    const winnerProfileId = arrangementWon ? jayId : jasonId;
    const winnerMilestone = arrangementWon
      ? "shipping_arrangement"
      : "shipping_handover";
    const taskStates = await db
      .selectFrom("reminder_work_task_states")
      .select([
        "milestone",
        "assignment_mode",
        "assignee_profile_id",
        "ownership_version",
        "responsibility",
      ])
      .where("entity_kind", "=", "order")
      .where("entity_id", "=", orderId)
      .where("episode_key", "=", depositEventId)
      .execute();
    expect(taskStates).toHaveLength(1);
    expect(taskStates[0]).toMatchObject({
      milestone: winnerMilestone,
      assignment_mode: "manual",
      assignee_profile_id: winnerProfileId,
      ownership_version: 1,
      responsibility: "logistics",
    });

    const stream = await db
      .selectFrom("reminder_work_streams")
      .select([
        "assignment_mode",
        "assignee_profile_id",
        "ownership_version",
        "responsibility",
      ])
      .where("entity_kind", "=", "order")
      .where("entity_id", "=", orderId)
      .where("episode_key", "=", depositEventId)
      .where("responsibility", "=", "logistics")
      .executeTakeFirstOrThrow();
    expect(stream).toMatchObject({
      assignment_mode: "manual",
      assignee_profile_id: winnerProfileId,
      ownership_version: 2,
      responsibility: "logistics",
    });

    const auditCounts = await sql<{ event_kind: string; count: string }>`
      select event_kind::text as event_kind, count(*)::text as count
        from public.reminder_work_audit_events
       where entity_id = ${orderId}::uuid
         and event_kind in ('task_claimed', 'stream_assignment_changed')
       group by event_kind
    `.execute(db);
    expect(
      Object.fromEntries(auditCounts.rows.map((row) => [row.event_kind, row.count])),
    ).toEqual({
      task_claimed: "1",
      stream_assignment_changed: "1",
    });
  }, 30_000);
});
