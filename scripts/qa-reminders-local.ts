/**
 * Local-only reminders QA tooling; never imported by the application and
 * individually excluded from the application image via .dockerignore.
 *
 * Fixture + role switcher for the reminders feature. Commands:
 *
 *   seed                     — REMQA profiles (admin/consultant/ops) + synthetic
 *                              leads/orders covering due, upcoming, re-entry,
 *                              suppressed and unanchored cases. Rerunnable.
 *   use admin|consultant|ops — move the is_presales_owner flag (the
 *                              LOCAL_DEV_AUTH_BYPASS selector) to that fixture
 *                              profile. Original owner recorded for restore.
 *   restore                  — return the flag to the recorded profile.
 *   advance <order-ref>      — insert the next stage event now (clears the old
 *                              stage reminder and opens the next episode).
 *   lead-date <lead-ref> <YYYY-MM-DD> — move a lead's next action date.
 *
 * Usage:
 *   DATABASE_URL=postgresql://127.0.0.1:55439/drapeworks_reminders_local \
 *     npx tsx scripts/qa-reminders-local.ts <command> [args]
 */
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import type {
  DB,
  FulfilmentStatus,
  LeadClosureReason,
  LeadFunnelStage,
} from "../src/lib/db/schema";
import { STATUS_FLOW } from "../src/lib/status-flow";
import { mobileKey } from "../src/lib/customers/identity-key";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("Pass the isolated local DATABASE_URL explicitly");
}
const target = new URL(connectionString);
if (
  !["postgresql:", "postgres:"].includes(target.protocol) ||
  target.hostname !== "127.0.0.1" ||
  target.port !== "55439" ||
  target.pathname !== "/drapeworks_reminders_local"
) {
  throw new Error(
    "Refusing non-test destination — expected postgresql://127.0.0.1:55439/drapeworks_reminders_local",
  );
}

const db = new Kysely<DB>({
  dialect: new PostgresDialect({
    pool: new Pool({ connectionString, ssl: false, max: 1 }),
  }),
});

const STATE_PATH = join(tmpdir(), "drapeworks-reminders-presales-owner.json");
const id = (n: number) =>
  `ee110000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const sgDate = (offsetDays: number) =>
  new Date(Date.now() + (8 + offsetDays * 24) * 3_600_000)
    .toISOString()
    .slice(0, 10);

const PROFILES = {
  admin: { key: 1, email: "remqa-admin@example.test", name: "REMQA Admin" },
  consultant: {
    key: 2,
    email: "remqa-consultant@example.test",
    name: "REMQA Consultant",
  },
  ops: { key: 3, email: "remqa-ops@example.test", name: "REMQA Ops" },
} as const;

type FixtureRole = keyof typeof PROFILES;

async function seed() {
  await db.transaction().execute(async (trx) => {
    const existing = async (
      table:
        | "profiles"
        | "customers"
        | "leads"
        | "orders"
        | "order_status_events"
        | "fulfilment_arrangements",
      ids: string[],
    ) =>
      new Set(
        (
          await trx
            .selectFrom(table)
            .select("id")
            .where("id", "in", ids)
            .execute()
        ).map((row) => row.id),
      );

    // ── fixture profiles (fixed roles; flag moves between them) ──────────
    // profiles.id references auth.users.id, so the auth row must exist first.
    // The handle_new_auth_user trigger auto-creates the profile (id, email,
    // full_name from raw_user_meta_data), which we then fix up in place. The
    // clone's auth.users carries only id/email/raw_*_meta_data/timestamps —
    // the same shape real Supabase accepts for a minimal insert.
    const profileRows = (
      Object.keys(PROFILES) as FixtureRole[]
    ).map((role) => ({ role, ...PROFILES[role] }));
    for (const p of profileRows) {
      await sql`
        insert into auth.users (id, email, raw_user_meta_data)
        values (
          ${id(p.key)}::uuid, ${p.email},
          jsonb_build_object('full_name', ${p.name}::text)
        )
        on conflict (id) do nothing
      `.execute(trx);
      const existingProfile = await trx
        .selectFrom("profiles")
        .select("id")
        .where("id", "=", id(p.key))
        .executeTakeFirst();
      if (existingProfile) {
        await sql`alter table public.profiles disable trigger profiles_guard_role_update`.execute(trx);
        await trx
          .updateTable("profiles")
          .set({
            email: p.email,
            full_name: p.name,
            role: p.role,
            is_active: true,
          })
          .where("id", "=", id(p.key))
          .execute();
        await sql`alter table public.profiles enable trigger profiles_guard_role_update`.execute(trx);
      } else {
        await trx
          .insertInto("profiles")
          .values({
            id: id(p.key),
            email: p.email,
            full_name: p.name,
            role: p.role,
            is_active: true,
            is_presales_owner: false,
          })
          .execute();
      }
    }

    // ── shared customer ────────────────────────────────────────────────
    const CUSTOMER = id(10);
    if (!(await existing("customers", [CUSTOMER])).has(CUSTOMER)) {
      await trx
        .insertInto("customers")
        .values({
          id: CUSTOMER,
          name: "REMQA Fixture Customer",
          mobile: "90000010",
          // Phase 18A: keep the stored identity key in step with the mobile.
          mobile_key: mobileKey("90000010"),
        })
        .execute();
    }

    // ── leads ──────────────────────────────────────────────────────────
    const leads: {
      key: number;
      ref: string;
      name: string;
      stage: LeadFunnelStage;
      outcome:
        | "Awaiting Customer"
        | "No Response"
        | "Customer Replied"
        | "Customer Declined"
        | null;
      dateOffset: number | null;
      archived?: boolean;
      closure?: LeadClosureReason;
    }[] = [
      { key: 101, ref: "REMQA-L01", name: "REMQA overdue lead", stage: "Activate Lead – Short Term", outcome: "Awaiting Customer", dateOffset: -2 },
      { key: 102, ref: "REMQA-L02", name: "REMQA today lead", stage: "Send Quotation", outcome: "No Response", dateOffset: 0 },
      { key: 103, ref: "REMQA-L03", name: "REMQA upcoming lead", stage: "Book Appointment", outcome: "Awaiting Customer", dateOffset: 3 },
      { key: 104, ref: "REMQA-L04", name: "REMQA lost lead (suppressed)", stage: "Lost", outcome: null, dateOffset: -1, closure: "Other" },
      { key: 105, ref: "REMQA-L05", name: "REMQA undated lead (no reminder)", stage: "Qualify Lead", outcome: "Customer Replied", dateOffset: null },
      { key: 106, ref: "REMQA-L06", name: "REMQA handed-over lead (suppressed)", stage: "Collect Deposit", outcome: "Awaiting Customer", dateOffset: -1 },
      { key: 107, ref: "REMQA-L07", name: "REMQA archived lead (suppressed)", stage: "Send Quotation", outcome: "Awaiting Customer", dateOffset: -1, archived: true },
      { key: 108, ref: "REMQA-L08", name: "REMQA declined lead (suppressed)", stage: "Send Quotation", outcome: "Customer Declined", dateOffset: -1 },
    ];
    // Phase 18D: the customer is the lead's identity, so each scenario lead
    // gets its own customer carrying the scenario label (one live lead per
    // customer since Phase 18B).
    const leadCustomer = (leadKey: number) => id(600 + leadKey);
    const existingLeadCustomers = await existing(
      "customers",
      leads.map((l) => leadCustomer(l.key)),
    );
    for (const l of leads.filter(
      (l) => !existingLeadCustomers.has(leadCustomer(l.key)),
    )) {
      await trx
        .insertInto("customers")
        .values({ id: leadCustomer(l.key), name: l.name })
        .execute();
    }
    const existingLeads = await existing(
      "leads",
      leads.map((l) => id(l.key)),
    );
    for (const l of leads.filter((l) => !existingLeads.has(id(l.key)))) {
      await trx
        .insertInto("leads")
        .values({
          id: id(l.key),
          lead_ref: l.ref,
          contact_channel: "Telegram",
          source: "Other",
          inbound_outbound: "Inbound",
          primary_product: "Curtains",
          customer_id: leadCustomer(l.key),
          funnel_stage: l.stage,
          lead_status: l.stage === "Lost" ? "Closed – Lost" : "Active",
          closure_reason: l.closure ?? null,
          last_outcome: l.outcome,
          next_action_date:
            l.dateOffset === null ? null : sgDate(l.dateOffset),
          is_archived: l.archived ?? false,
          owner_id: id(PROFILES.consultant.key),
          assigned_consultant_id: id(PROFILES.consultant.key),
          first_initiated_at: daysAgo(60),
        })
        .execute();
    }

    // ── orders + status events ─────────────────────────────────────────
    type Ev = {
      status: FulfilmentStatus;
      at: Date;
      note: string;
      /** Explicit fixture id key — needed to control uuid sort on tied timestamps. */
      key?: number;
    };
    const orders: {
      key: number;
      note: string;
      leadKey?: number;
      events: Ev[];
      forceStatus?: FulfilmentStatus;
    }[] = [
      {
        key: 201,
        note: "REMQA po_ready, anchored 3d ago; same-status note must not reset",
        events: [
          { status: "order_recorded", at: daysAgo(10), note: "REMQA" },
          { status: "quotation_sent", at: daysAgo(9), note: "REMQA" },
          { status: "deposit_received", at: daysAgo(8), note: "REMQA" },
          { status: "po_ready", at: daysAgo(3), note: "REMQA episode start" },
          { status: "po_ready", at: daysAgo(1), note: "REMQA same-status note" },
        ],
      },
      {
        key: 202,
        note: "REMQA sent_to_vendor, re-entered after revert — anchor is re-entry",
        events: [
          { status: "order_recorded", at: daysAgo(15), note: "REMQA" },
          { status: "quotation_sent", at: daysAgo(14), note: "REMQA" },
          { status: "deposit_received", at: daysAgo(13), note: "REMQA" },
          { status: "po_ready", at: daysAgo(12), note: "REMQA" },
          { status: "sent_to_vendor", at: daysAgo(11), note: "REMQA first" },
          { status: "po_ready", at: daysAgo(10), note: "REMQA revert" },
          { status: "sent_to_vendor", at: daysAgo(6), note: "REMQA re-entry" },
        ],
      },
      {
        key: 203,
        note: "REMQA delivered_checked WITH active fulfilment — suppressed",
        events: [
          { status: "order_recorded", at: daysAgo(30), note: "REMQA" },
          { status: "quotation_sent", at: daysAgo(28), note: "REMQA" },
          { status: "deposit_received", at: daysAgo(26), note: "REMQA" },
          { status: "po_ready", at: daysAgo(24), note: "REMQA" },
          { status: "sent_to_vendor", at: daysAgo(22), note: "REMQA" },
          { status: "sent_logistic", at: daysAgo(18), note: "REMQA" },
          { status: "shipping_sg", at: daysAgo(12), note: "REMQA" },
          { status: "delivered_checked", at: daysAgo(4), note: "REMQA" },
        ],
      },
      {
        key: 204,
        note: "REMQA delivered_checked with cancelled fulfilment — not suppressed",
        events: [
          { status: "order_recorded", at: daysAgo(30), note: "REMQA" },
          { status: "quotation_sent", at: daysAgo(28), note: "REMQA" },
          { status: "deposit_received", at: daysAgo(26), note: "REMQA" },
          { status: "po_ready", at: daysAgo(24), note: "REMQA" },
          { status: "sent_to_vendor", at: daysAgo(22), note: "REMQA" },
          { status: "sent_logistic", at: daysAgo(18), note: "REMQA" },
          { status: "shipping_sg", at: daysAgo(12), note: "REMQA" },
          { status: "delivered_checked", at: daysAgo(4), note: "REMQA" },
        ],
      },
      {
        key: 205,
        note: "REMQA status ahead of events — no reliable anchor, no reminder",
        events: [
          { status: "order_recorded", at: daysAgo(9), note: "REMQA" },
          { status: "quotation_sent", at: daysAgo(8), note: "REMQA" },
          { status: "deposit_received", at: daysAgo(7), note: "REMQA" },
        ],
        forceStatus: "shipping_sg",
      },
      {
        key: 206,
        note: "REMQA handover order — carries lead L06 at deposit_received",
        leadKey: 106,
        events: [
          { status: "order_recorded", at: daysAgo(6), note: "REMQA" },
          { status: "quotation_sent", at: daysAgo(5), note: "REMQA" },
          { status: "deposit_received", at: daysAgo(4), note: "REMQA" },
        ],
      },
      {
        key: 207,
        note: "REMQA tied-batch advance — sent_logistic and shipping_sg share one timestamp",
        events: [
          { status: "order_recorded", at: daysAgo(20), note: "REMQA" },
          { status: "quotation_sent", at: daysAgo(19), note: "REMQA" },
          { status: "deposit_received", at: daysAgo(18), note: "REMQA" },
          { status: "po_ready", at: daysAgo(15), note: "REMQA" },
          { status: "sent_to_vendor", at: daysAgo(12), note: "REMQA" },
          // status.ts writes both transitions in ONE transaction, so the
          // timestamps tie. The sent_logistic row carries the HIGHER uuid,
          // reproducing the arbitrary id-tiebreak case: an id-ordered stream
          // ends on sent_logistic even though the order is at shipping_sg.
          {
            key: 511,
            status: "sent_logistic",
            at: daysAgo(5),
            note: "REMQA tied batch",
          },
          {
            key: 510,
            status: "shipping_sg",
            at: daysAgo(5),
            note: "REMQA tied batch",
          },
        ],
      },
    ];

    const existingOrders = await existing(
      "orders",
      orders.map((o) => id(o.key)),
    );
    for (const o of orders.filter((o) => !existingOrders.has(id(o.key)))) {
      await trx
        .insertInto("orders")
        .values({
          id: id(o.key),
          // An order filed on a lead belongs to that lead's customer.
          customer_id: o.leadKey ? leadCustomer(o.leadKey) : CUSTOMER,
          consultant_id: id(PROFILES.consultant.key),
          lead_id: o.leadKey ? id(o.leadKey) : null,
          development: "REMQA Residences",
          general_notes: o.note,
          is_draft: false,
          // display_id / seq_year / seq_num are filled by the assign trigger.
          display_id: "",
          seq_year: 0,
          seq_num: 0,
        })
        .execute();
    }

    let eventKey = 300;
    const eventRows = orders.flatMap((o) =>
      o.events.map((e) => ({
        key: eventKey++,
        orderKey: o.key,
        orderExists: !existingOrders.has(id(o.key)),
        ...e,
      })),
    );
    const existingEvents = await existing(
      "order_status_events",
      eventRows.map((e) => id(e.key)),
    );
    for (const e of eventRows.filter(
      (e) => e.orderExists && !existingEvents.has(id(e.key)),
    )) {
      await trx
        .insertInto("order_status_events")
        .values({
          id: id(e.key),
          order_id: id(e.orderKey),
          status: e.status,
          note: e.note,
          created_at: e.at,
        })
        .execute();
    }
    if (orders.find((o) => o.key === 205)?.forceStatus) {
      await trx
        .updateTable("orders")
        .set({ current_status: "shipping_sg" })
        .where("id", "=", id(205))
        .execute();
    }

    // ── fulfilment arrangements ────────────────────────────────────────
    const arrangements = [
      { key: 401, orderKey: 203, cancelled: false },
      { key: 402, orderKey: 204, cancelled: true },
    ];
    const existingArrangements = await existing(
      "fulfilment_arrangements",
      arrangements.map((a) => id(a.key)),
    );
    for (const a of arrangements.filter(
      (a) => !existingArrangements.has(id(a.key)),
    )) {
      await trx
        .insertInto("fulfilment_arrangements")
        .values({
          id: id(a.key),
          order_id: id(a.orderKey),
          address: "REMQA Residences",
          scheduled_at: daysAgo(-3),
          cancelled_at: a.cancelled ? daysAgo(1) : null,
          created_by: id(PROFILES.admin.key),
        })
        .execute();
    }
  });

  console.log(
    [
      "REMQA fixture seeded.",
      `  profiles: ${Object.values(PROFILES)
        .map((p) => p.email)
        .join(", ")}`,
      "  leads: REMQA-L01 overdue, L02 today, L03 upcoming, L04 lost,",
      "         L05 undated, L06 handed over, L07 archived, L08 declined",
      "  orders: 201 po_ready (anchored 3d, same-status note), 202 sent_to_vendor (re-entry),",
      "         203 delivered+active fulfilment (suppressed), 204 delivered+cancelled (shows),",
      "         205 unanchored (no reminder), 206 deposit (handover for L06),",
      "         207 shipping_sg tied-batch (sent_logistic+shipping_sg same timestamp)",
      "Next: `use <role>` to pick the bypass profile, then start-reminders-local.mjs",
    ].join("\n"),
  );
}

async function movePresalesOwner(next: FixtureRole | "restore") {
  type Saved = { profileId: string; database: string };
  let saved: Saved | null = null;
  try {
    saved = JSON.parse(await readFile(STATE_PATH, "utf8")) as Saved;
    if (saved.database !== target.pathname) saved = null;
  } catch {
    saved = null;
  }
  if (next === "restore" && !saved) {
    throw new Error("No recorded owner to restore; no changes made");
  }

  await db.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom("profiles")
      .select(["id"])
      .where("is_presales_owner", "=", true)
      .executeTakeFirst();
    if (next !== "restore" && !saved) {
      if (!current) throw new Error("No current presales owner found");
      await writeFile(
        STATE_PATH,
        JSON.stringify({ profileId: current.id, database: target.pathname }),
        { flag: "wx", mode: 0o600 },
      );
    }
    const targetId =
      next === "restore" ? saved!.profileId : id(PROFILES[next].key);
    if (next !== "restore") {
      const check = await trx
        .selectFrom("profiles")
        .select(["id", "email"])
        .where("id", "=", targetId)
        .executeTakeFirst();
      if (!check?.email.endsWith("@example.test")) {
        throw new Error("Target is not a synthetic fixture profile; refusing");
      }
    }
    await trx
      .updateTable("profiles")
      .set({ is_presales_owner: false })
      .where("is_presales_owner", "=", true)
      .execute();
    const changed = await trx
      .updateTable("profiles")
      .set({ is_presales_owner: true })
      .where("id", "=", targetId)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows ?? 0) !== 1) {
      throw new Error("Expected exactly one profile update");
    }
  });
  if (next === "restore") await unlink(STATE_PATH);
  console.log(
    next === "restore"
      ? "Presales-owner flag restored. Run `seed` if fixture profiles are still needed."
      : `Bypass profile is now the REMQA ${next} — restart the dev server if already running.`,
  );
}

async function advance(orderRef: string) {
  const order = await db
    .selectFrom("orders")
    .select(["id", "current_status"])
    .where(sql<string>`coalesce(nullif(order_reference, ''), display_id)`, "=", orderRef)
    .executeTakeFirst();
  if (!order) throw new Error(`Order ${orderRef} not found`);
  const next = STATUS_FLOW[STATUS_FLOW.indexOf(order.current_status) + 1];
  if (!next) throw new Error("Order is already at the final status");
  await db
    .insertInto("order_status_events")
    .values({
      order_id: order.id,
      status: next,
      note: "REMQA advance",
    })
    .execute();
  console.log(`${orderRef}: ${order.current_status} → ${next}`);
}

async function leadDate(leadRef: string, date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Date must be YYYY-MM-DD");
  }
  const changed = await db
    .updateTable("leads")
    .set({ next_action_date: date })
    .where("lead_ref", "=", leadRef)
    .where("lead_ref", "like", "REMQA-%")
    .executeTakeFirst();
  if (Number(changed.numUpdatedRows ?? 0) !== 1) {
    throw new Error(`Fixture lead ${leadRef} not found`);
  }
  console.log(`${leadRef}: next_action_date → ${date}`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "seed":
      await seed();
      break;
    case "use":
      if (args[0] !== "admin" && args[0] !== "consultant" && args[0] !== "ops") {
        throw new Error("use admin|consultant|ops");
      }
      await movePresalesOwner(args[0]);
      break;
    case "restore":
      await movePresalesOwner("restore");
      break;
    case "advance":
      if (!args[0]) throw new Error("advance <order-ref>");
      await advance(args[0]);
      break;
    case "lead-date":
      if (!args[0] || !args[1]) {
        throw new Error("lead-date <lead-ref> <YYYY-MM-DD>");
      }
      await leadDate(args[0], args[1]);
      break;
    default:
      throw new Error(
        "Commands: seed | use <role> | restore | advance <order-ref> | lead-date <ref> <date>",
      );
  }
}

main()
  .catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : "qa-reminders-local failed",
    );
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
