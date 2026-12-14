// Phase 18A customer identity against the real local Postgres (disposable
// cluster only). Run:
//   CUSTOMER_IDENTITY_TEST_DATABASE_URL=postgresql://127.0.0.1:55439/drapeworks_priority_local \
//     npx vitest run src/lib/customers/customer-identity.integration.test.ts
// and again with CUSTOMER_IDENTITY_ENFORCE=1, which runs the enforce
// migration's up() (data/migrations/20261214100000_customer_identity_enforce.ts)
// for the run and its down() afterwards; the repair-script cases need
// customer-less leads and are skipped then.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ role: vi.fn(), session: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.role, requireSession: mocks.session }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: vi.fn(async () => {}), unsyncAppointment: vi.fn(async () => {}) }));
vi.mock("@/lib/zoho/salutation-sync", async (original) => ({
  ...(await original<typeof import("@/lib/zoho/salutation-sync")>()),
  syncZohoSalutation: vi.fn(async () => {}),
}));

import { db } from "@/lib/db/kysely";
import {
  down as enforceDown,
  up as enforceUp,
} from "../../../data/migrations/20261214100000_customer_identity_enforce";
import { bookAppointment } from "@/lib/actions/appointments";
import { mergeCustomers, previewCustomerMerge, updateCustomerContact } from "@/lib/actions/customers";
import { createLead, editLeadDetails, quickEditLead } from "@/lib/actions/leads";
import { resolveOrderCustomer } from "@/lib/actions/order-customer";
import { findOrCreateCustomer } from "./identity";
import { loadPastCustomers } from "./past-customer";

const url = process.env.CUSTOMER_IDENTITY_TEST_DATABASE_URL;
const enforce = process.env.CUSTOMER_IDENTITY_ENFORCE === "1";
const repoRoot = path.resolve(__dirname, "../../..");
// Migrations take an untyped Kysely (repo convention); the enforce migration
// runs on the app's own connection so the suite sees exactly what it applied.
const migrationDb = () => db as unknown as Kysely<unknown>;
const RUN = randomUUID().slice(0, 6);
const admin = randomUUID();
const consultant = randomUUID();
let seq = Math.floor(Math.random() * 400_000) + 100_000;

const fixtureIds = {
  profiles: new Set<string>([admin, consultant]),
  customers: new Set<string>(),
  leads: new Set<string>(),
  orders: new Set<string>(),
  appointments: new Set<string>(),
};
const trackCustomer = <T extends { id: string }>(row: T): T => {
  fixtureIds.customers.add(row.id);
  return row;
};
const trackLead = <T extends { id: string }>(row: T): T => {
  fixtureIds.leads.add(row.id);
  return row;
};

// Unique, synthetic 8-digit mobiles per run (8xxxxxxx), never placeholders.
const mobile = () => `8${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
const as = (id: string, role: "admin" | "consultant") => {
  const session = { user: { id }, profile: { id, role, is_active: true } };
  mocks.role.mockResolvedValue(session);
  mocks.session.mockResolvedValue(session);
};

async function profile(id: string, role: string) {
  await sql`insert into auth.users(id,email) values(${id}::uuid,${`identity-${id}@example.test`})`.execute(db);
  await sql`delete from public.profiles where id=${id}::uuid`.execute(db);
  await sql`insert into public.profiles(id,email,role,full_name,is_active) values(${id}::uuid,${`identity-${id}@example.test`},${role},${`Identity ${role} ${RUN}`},true)`.execute(db);
}

async function customer(name: string, values: { mobile?: string | null; telegram?: string | null; keyed?: boolean } = {}) {
  const mobileValue = values.mobile === undefined ? mobile() : values.mobile;
  const key = values.keyed === false ? null : mobileValue ? mobileValue.replace(/\D/g, "").slice(-8) : null;
  const row = await db.insertInto("customers").values({
    name, mobile: mobileValue, mobile_key: key, telegram_chat_id: values.telegram ?? null, created_by: admin,
  }).returning(["id", "mobile"]).executeTakeFirstOrThrow();
  return trackCustomer(row);
}

async function lead(name: string, customerId: string | null, values: { mobile?: string | null; telegram?: string | null; status?: string; stage?: string; archived?: boolean } = {}) {
  const status = values.status ?? "Active";
  const stage = values.stage ?? (status === "Closed – Lost" ? "Lost" : "Qualify Lead");
  const row = await db.insertInto("leads").values({
    lead_ref: `IDT-${RUN}-${seq++}`, name, mobile: values.mobile ?? null, telegram_chat_id: values.telegram ?? null,
    contact_channel: values.telegram ? "Telegram" : "Other", owner_id: consultant,
    lead_status: status as never, funnel_stage: stage as never, closure_reason: stage === "Lost" ? "Other" as never : null,
    customer_id: customerId, first_initiated_at: new Date(), is_archived: values.archived ?? false,
  } as never).returning(["id", "lead_ref", "updated_at"]).executeTakeFirstOrThrow();
  return trackLead(row as { id: string; lead_ref: string; updated_at: Date });
}

async function order(customerId: string, leadId: string | null, status = "order_recorded") {
  const id = randomUUID();
  const n = seq++;
  await sql`
    insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,current_status,price_quoted_cents,deposit_cents,development,site_address)
    values (${id}::uuid,${`IDT-${n}`},2097,${n},${customerId}::uuid,${consultant}::uuid,${leadId}::uuid,${status},240000,${status === "order_recorded" ? 0 : 50000},'Identity Estate','1 Identity Way')
  `.execute(db);
  fixtureIds.orders.add(id);
  return id;
}

async function appointment(leadId: string, customerId: string) {
  const row = await db.insertInto("appointments").values({
    lead_id: leadId, customer_id: customerId, scheduled_at: new Date(Date.now() + 7 * 86_400_000), duration_mins: 90,
    address: "1 Identity Way", status: "scheduled", created_by: consultant,
  } as never).returning("id").executeTakeFirstOrThrow();
  fixtureIds.appointments.add(row.id as string);
  return row.id as string;
}

const customerOf = async (leadId: string) =>
  (await db.selectFrom("leads").select("customer_id").where("id", "=", leadId).executeTakeFirstOrThrow()).customer_id;

const trackCreatedLead = async (id: string) => {
  fixtureIds.leads.add(id);
  const customerId = await customerOf(id);
  if (customerId) fixtureIds.customers.add(customerId);
};

const seedIds = (ids: Set<string>) => ["00000000-0000-0000-0000-000000000000", ...ids];

// Every row goes in one transaction, children before parents. The temp-table
// closure also picks up rows created indirectly by the actions and by the
// external repair script (they are owned by this suite's synthetic profiles).
async function deleteIdentityFixtures() {
  const profileSeeds = seedIds(fixtureIds.profiles);
  const customerSeeds = seedIds(fixtureIds.customers);
  const leadSeeds = seedIds(fixtureIds.leads);
  const orderSeeds = seedIds(fixtureIds.orders);
  const appointmentSeeds = seedIds(fixtureIds.appointments);
  await db.transaction().execute(async (trx) => {
    await sql`select set_config('app.allow_locked_order_delete','on',true)`.execute(trx);
    await sql`create temporary table identity_cleanup_profiles(id uuid primary key) on commit drop`.execute(trx);
    await sql`create temporary table identity_cleanup_customers(id uuid primary key) on commit drop`.execute(trx);
    await sql`create temporary table identity_cleanup_leads(id uuid primary key) on commit drop`.execute(trx);
    await sql`create temporary table identity_cleanup_orders(id uuid primary key) on commit drop`.execute(trx);
    await sql`create temporary table identity_cleanup_appointments(id uuid primary key) on commit drop`.execute(trx);

    await sql`
      insert into identity_cleanup_profiles(id)
      select id from public.profiles
       where email like 'identity-%@example.test'
          or full_name ~ '^Identity (admin|consultant) [0-9a-f]{6}$'
          or id = any(${profileSeeds}::uuid[])
      on conflict do nothing
    `.execute(trx);
    await sql`
      insert into identity_cleanup_customers(id)
      select c.id from public.customers c
       where c.created_by in (select id from identity_cleanup_profiles)
          or c.id = any(${customerSeeds}::uuid[])
          or (
            c.name ~ ' [0-9a-f]{6}$'
            and (
              exists (
                select 1 from public.leads l
                 where l.customer_id = c.id
                   and (l.lead_ref like 'IDT-%' or l.owner_id in (select id from identity_cleanup_profiles))
              )
              or exists (
                select 1 from public.orders o
                 where o.customer_id = c.id
                   and (o.development = 'Identity Estate' or o.consultant_id in (select id from identity_cleanup_profiles))
              )
              or exists (
                select 1 from public.appointments a
                 where a.customer_id = c.id
                   and (a.address = '1 Identity Way' or a.created_by in (select id from identity_cleanup_profiles))
              )
            )
          )
      on conflict do nothing
    `.execute(trx);
    await sql`
      insert into identity_cleanup_leads(id)
      select l.id from public.leads l
       where l.lead_ref like 'IDT-%'
          or l.owner_id in (select id from identity_cleanup_profiles)
          or l.assigned_consultant_id in (select id from identity_cleanup_profiles)
          or l.id = any(${leadSeeds}::uuid[])
      on conflict do nothing
    `.execute(trx);
    await sql`
      insert into identity_cleanup_orders(id)
      select o.id from public.orders o
       where o.development = 'Identity Estate'
          or o.consultant_id in (select id from identity_cleanup_profiles)
          or o.id = any(${orderSeeds}::uuid[])
      on conflict do nothing
    `.execute(trx);
    await sql`
      insert into identity_cleanup_appointments(id)
      select a.id from public.appointments a
       where a.address = '1 Identity Way'
          or a.created_by in (select id from identity_cleanup_profiles)
          or a.id = any(${appointmentSeeds}::uuid[])
      on conflict do nothing
    `.execute(trx);

    // Close the fixture graph: a customer merged into a fixture, a lead/order/
    // appointment attached to one, or a job belonging to one is part of the
    // same synthetic object graph and blocks the parent delete if left behind.
    await sql`
      do $$
      declare
        v_before bigint;
        v_after bigint;
      begin
        loop
          select (select count(*) from identity_cleanup_customers)
               + (select count(*) from identity_cleanup_leads)
               + (select count(*) from identity_cleanup_orders)
               + (select count(*) from identity_cleanup_appointments)
            into v_before;

          insert into identity_cleanup_customers(id)
          select s.id from (
            select l.customer_id as id from public.leads l join identity_cleanup_leads f on f.id = l.id where l.customer_id is not null
            union
            select o.customer_id as id from public.orders o join identity_cleanup_orders f on f.id = o.id
            union
            select a.customer_id as id from public.appointments a join identity_cleanup_appointments f on f.id = a.id
            union
            select c.merged_into_id as id from public.customers c join identity_cleanup_customers f on f.id = c.id where c.merged_into_id is not null
            union
            select c.id from public.customers c join identity_cleanup_customers f on f.id = c.merged_into_id
          ) s
          on conflict do nothing;

          insert into identity_cleanup_leads(id)
          select s.id from (
            select o.lead_id as id from public.orders o join identity_cleanup_orders f on f.id = o.id where o.lead_id is not null
            union
            select a.lead_id as id from public.appointments a join identity_cleanup_appointments f on f.id = a.id
            union
            select l.id from public.leads l join identity_cleanup_customers f on f.id = l.customer_id
            union
            select l.merged_into_lead_id as id from public.leads l join identity_cleanup_leads f on f.id = l.id where l.merged_into_lead_id is not null
            union
            select l.id from public.leads l join identity_cleanup_leads f on f.id = l.merged_into_lead_id
          ) s
          on conflict do nothing;

          insert into identity_cleanup_orders(id)
          select s.id from (
            select o.id from public.orders o join identity_cleanup_customers f on f.id = o.customer_id
            union
            select o.id from public.orders o join identity_cleanup_leads f on f.id = o.lead_id
          ) s
          on conflict do nothing;

          insert into identity_cleanup_appointments(id)
          select s.id from (
            select a.id from public.appointments a join identity_cleanup_customers f on f.id = a.customer_id
            union
            select a.id from public.appointments a join identity_cleanup_leads f on f.id = a.lead_id
          ) s
          on conflict do nothing;

          select (select count(*) from identity_cleanup_customers)
               + (select count(*) from identity_cleanup_leads)
               + (select count(*) from identity_cleanup_orders)
               + (select count(*) from identity_cleanup_appointments)
            into v_after;
          exit when v_after = v_before;
        end loop;
      end $$;
    `.execute(trx);

    // Restrict/no-action invoice, payment, quotation and fulfilment children
    // first; then the orders themselves (the locked-order trigger is opted in
    // transaction-locally above). Rooms, windows, photos and shipment events
    // cascade with the order.
    await sql`delete from public.order_invoice_commercial_events where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_invoice_commercial where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_invoice_audit where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_invoice_recovery_permits where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_invoice_ledger where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_payments where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`
      delete from public.order_quotation_versions
       where quotation_id in (select id from public.order_quotations where order_id in (select id from identity_cleanup_orders))
    `.execute(trx);
    await sql`delete from public.order_quotations where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_shipment_events where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_shipments where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`
      delete from public.fulfilment_arrangement_events
       where arrangement_id in (select id from public.fulfilment_arrangements where order_id in (select id from identity_cleanup_orders))
    `.execute(trx);
    await sql`delete from public.fulfilment_arrangements where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.order_status_events where order_id in (select id from identity_cleanup_orders)`.execute(trx);
    await sql`delete from public.orders where id in (select id from identity_cleanup_orders)`.execute(trx);

    await sql`delete from public.appointment_estimates where appointment_id in (select id from identity_cleanup_appointments)`.execute(trx);
    await sql`
      delete from public.appointment_events
       where appointment_id in (select id from identity_cleanup_appointments)
          or lead_id in (select id from identity_cleanup_leads)
    `.execute(trx);
    await sql`delete from public.appointments where id in (select id from identity_cleanup_appointments)`.execute(trx);

    await sql`delete from public.lead_import_baselines where lead_id in (select id from identity_cleanup_leads)`.execute(trx);
    await sql`delete from public.lead_legacy_import where lead_id in (select id from identity_cleanup_leads)`.execute(trx);
    await sql`delete from public.lead_legacy_quotes where lead_id in (select id from identity_cleanup_leads)`.execute(trx);
    await sql`delete from public.lead_interactions where lead_id in (select id from identity_cleanup_leads)`.execute(trx);
    await sql`delete from public.lead_stage_events where lead_id in (select id from identity_cleanup_leads)`.execute(trx);
    // Merged leads are excluded from the one-live-lead index only while their
    // merge pointer is set; archive them in the same update so clearing that
    // pointer cannot trip the 18B constraint before the delete below.
    await sql`
      update public.leads
         set merged_into_lead_id = null, merged_at = null, is_archived = true
       where id in (select id from identity_cleanup_leads)
    `.execute(trx);
    await sql`delete from public.leads where id in (select id from identity_cleanup_leads)`.execute(trx);

    await sql`
      delete from public.customer_merges
       where survivor_id in (select id from identity_cleanup_customers)
          or merged_id in (select id from identity_cleanup_customers)
          or actor_id in (select id from identity_cleanup_profiles)
    `.execute(trx);
    await sql`
      delete from public.customer_zoho_links
       where customer_id in (select id from identity_cleanup_customers)
          or confirmed_by in (select id from identity_cleanup_profiles)
    `.execute(trx);
    // Clearing merge pointers makes a loser live again. Mark the rows
    // suppressed in the same update so the 18A partial unique indexes never
    // see duplicate live keys inside this transaction.
    await sql`
      update public.customers
         set merged_into_id = null, merged_at = null, merged_by = null, identity_suppressed = true
       where id in (select id from identity_cleanup_customers)
    `.execute(trx);
    await sql`delete from public.customers where id in (select id from identity_cleanup_customers)`.execute(trx);

    await sql`delete from public.profiles where id in (select id from identity_cleanup_profiles)`.execute(trx);
    await sql`delete from auth.users where id in (select id from identity_cleanup_profiles)`.execute(trx);
  });
}

describe.skipIf(!url)("Phase 18A customer identity against real Postgres", () => {
  beforeAll(async () => {
    const u = new URL(url!);
    if (u.hostname !== "127.0.0.1" || u.port !== "55439" || u.pathname !== "/drapeworks_priority_local") {
      throw new Error("Refusing non-disposable database");
    }
    process.env.DATABASE_URL = url;
    // A crashed earlier invocation can otherwise leave duplicate identity keys,
    // customer-less repair leads, or out-of-cycle quotes that poison this run
    // (and the 18B suite's enforce preflight). Sweep only this suite's synthetic
    // object graph before creating this run's actors.
    await deleteIdentityFixtures();
    await profile(admin, "admin");
    await profile(consultant, "consultant");
    if (enforce) {
      // Repair whatever earlier runs left (customer-less leads, duplicate keys)
      // so the enforce migration's preflight passes, then apply it for this run.
      for (const step of ["1", "2"]) settle(step);
      await enforceUp(migrationDb());
    }
  }, 120_000);

  afterAll(async () => {
    try {
      // Rows first, then the enforce schema rollback. enforceDown only drops
      // the partial indexes and the leads.customer_id NOT NULL constraint — it
      // never reads fixture rows — so it does not need the rows to remain, and
      // cleaning first proves the deletes work under the stricter schema.
      await deleteIdentityFixtures();
    } finally {
      try {
        if (enforce) await enforceDown(migrationDb());
      } finally {
        await db.destroy();
      }
    }
  }, 60_000);

  it.runIf(enforce)("runs with the enforce migration applied", async () => {
    const applied = await sql<{ mobileIdx: string | null; telegramIdx: string | null; nullable: string }>`
      select to_regclass('public.customers_mobile_key_unique_idx')::text as "mobileIdx",
             to_regclass('public.customers_telegram_chat_id_unique_idx')::text as "telegramIdx",
             (select is_nullable from information_schema.columns where table_schema='public' and table_name='leads' and column_name='customer_id') as nullable
    `.execute(db);
    expect(applied.rows[0]).toEqual({
      mobileIdx: "customers_mobile_key_unique_idx",
      telegramIdx: "customers_telegram_chat_id_unique_idx",
      nullable: "NO",
    });
  });

  describe("findOrCreateCustomer", () => {
    it("matches a stored 8-digit key from a formatted +65 number without creating a customer or renaming", async () => {
      const digits = mobile();
      const existing = await customer(`Wren Halvard ${RUN}`, { mobile: digits });
      const result = await db.transaction().execute((trx) => findOrCreateCustomer(trx, {
        name: "Somebody Else", mobile: `+65 ${digits.slice(0, 4)} ${digits.slice(4)}`, createdBy: admin,
      }));
      expect(result).toEqual({ customerId: existing.id, matchedBy: "mobile", savedName: `Wren Halvard ${RUN}` });
      const count = await db.selectFrom("customers").select(({ fn }) => fn.countAll<number>().as("n")).where("mobile_key", "=", digits).executeTakeFirstOrThrow();
      expect(Number(count.n)).toBe(1);
    });

    it("inserts a new keyed customer, and matches a Telegram-only customer by chat id", async () => {
      const digits = mobile();
      const created = await db.transaction().execute((trx) => findOrCreateCustomer(trx, { name: `Ottilie Brask ${RUN}`, mobile: digits, createdBy: admin }));
      fixtureIds.customers.add(created.customerId);
      expect(created.matchedBy).toBeNull();
      const row = await db.selectFrom("customers").select(["mobile_key", "name"]).where("id", "=", created.customerId).executeTakeFirstOrThrow();
      expect(row).toEqual({ mobile_key: digits, name: `Ottilie Brask ${RUN}` });

      const chat = `7${digits}`;
      const tg = await customer(`Telegram Person ${RUN}`, { mobile: null, telegram: chat });
      const again = await db.transaction().execute((trx) => findOrCreateCustomer(trx, { name: "Anything", telegramChatId: chat, createdBy: admin }));
      expect(again).toMatchObject({ customerId: tg.id, matchedBy: "telegram" });
    });

    it("never matches a placeholder number", async () => {
      const a = await db.transaction().execute((trx) => findOrCreateCustomer(trx, { name: `Placeholder A ${RUN}`, mobile: "9123 4567", createdBy: admin }));
      const b = await db.transaction().execute((trx) => findOrCreateCustomer(trx, { name: `Placeholder B ${RUN}`, mobile: "91234567", createdBy: admin }));
      fixtureIds.customers.add(a.customerId);
      fixtureIds.customers.add(b.customerId);
      expect(a.customerId).not.toBe(b.customerId);
      expect(b.matchedBy).toBeNull();
    });
  });

  describe("createLead", () => {
    it("links an existing customer (Saved as) and refuses a second open or closed lead", async () => {
      as(consultant, "consultant");
      const digits = mobile();
      const past = await customer(`Ansel Fairweather ${RUN}`, { mobile: digits });
      const created = await createLead({
        name: "Typed Differently", mobile: `+65 ${digits}`, contact_channel: "Other", first_initiated_date: "2026-12-01",
      });
      expect(created).toMatchObject({ ok: true, savedAs: `Ansel Fairweather ${RUN}` });
      if (!created.ok) throw new Error(created.error);
      await trackCreatedLead(created.id);
      expect(await customerOf(created.id)).toBe(past.id);

      const open = await createLead({ name: "Again", mobile: digits, contact_channel: "Other", first_initiated_date: "2026-12-02" });
      expect(open).toMatchObject({ ok: false, conflict: { leadId: created.id } });
      if (open.ok) throw new Error("expected refusal");
      expect(open.error).toBe(`Ansel Fairweather ${RUN} already has an open lead ${(await db.selectFrom("leads").select("lead_ref").where("id", "=", created.id).executeTakeFirstOrThrow()).lead_ref}`);

      const closedDigits = mobile();
      const closedCustomer = await customer(`Brisa Calder ${RUN}`, { mobile: closedDigits });
      const closed = await lead(`Brisa Calder ${RUN}`, closedCustomer.id, { status: "Closed – Lost", stage: "Lost" });
      const second = await createLead({ name: "Brisa", mobile: closedDigits, contact_channel: "Other", first_initiated_date: "2026-12-02" });
      if (second.ok) throw new Error("expected refusal");
      // Phase 18B (PM S8): a closed lead is reopened, never duplicated.
      expect(second.error).toBe(`Brisa Calder ${RUN} already has lead ${closed.lead_ref}. Reopen it to start a new enquiry.`);
      expect(second).toMatchObject({ reopen: { leadId: closed.id, leadRef: closed.lead_ref } });
      const leads = await db.selectFrom("leads").select("id").where("customer_id", "=", closedCustomer.id).execute();
      expect(leads).toHaveLength(1);
    });

    it("keys a Telegram-only lead by chat id; a second create with that chat resolves to it", async () => {
      as(consultant, "consultant");
      const chat = `5${mobile()}`;
      const first = await createLead({ name: `Telly Vance ${RUN}`, telegram_chat_id: chat, contact_channel: "Telegram", first_initiated_date: "2026-12-01" });
      if (!first.ok) throw new Error(first.error);
      await trackCreatedLead(first.id);
      const customerId = await customerOf(first.id);
      const stored = await db.selectFrom("customers").select(["telegram_chat_id", "mobile"]).where("id", "=", customerId!).executeTakeFirstOrThrow();
      expect(stored).toEqual({ telegram_chat_id: chat, mobile: null });
      const second = await createLead({ name: "Other Name", telegram_chat_id: chat, contact_channel: "Telegram", first_initiated_date: "2026-12-02" });
      expect(second).toMatchObject({ ok: false, conflict: { leadId: first.id } });
    });
  });

  describe("createLead refusal names the open lead first", () => {
    it("names the open lead even when a closed lead is newer", async () => {
      as(consultant, "consultant");
      const digits = mobile();
      const both = await customer(`Open And Closed ${RUN}`, { mobile: digits });
      const open = await lead(`Open And Closed ${RUN}`, both.id);
      await lead(`Open And Closed ${RUN}`, both.id, { status: "Closed – Lost", stage: "Lost", archived: true });
      const refused = await createLead({ name: "Anyone", mobile: digits, contact_channel: "Other", first_initiated_date: "2026-12-03" });
      expect(refused).toMatchObject({ ok: false, conflict: { leadId: open.id, leadRef: open.lead_ref } });
      if (refused.ok) throw new Error("expected refusal");
      expect(refused.error).toBe(`Open And Closed ${RUN} already has an open lead ${open.lead_ref}`);
    });
  });

  describe("lead edit collision and Link", () => {
    it("shows the match, lets a consultant Link (A-Z passes), and the lead lands on the survivor atomically", async () => {
      const digits = mobile();
      const past = await customer(`Corliss Payne ${RUN}`, { mobile: digits });
      const pastLead = await lead(`Corliss Payne ${RUN}`, past.id, { status: "Closed – Won", stage: "Won" });
      await order(past.id, pastLead.id, "deposit_received");
      const tgCustomer = await customer(`Corliss P ${RUN}`, { mobile: null, telegram: `6${digits}` });
      const tgLead = await lead(`Corliss P ${RUN}`, tgCustomer.id, { telegram: `6${digits}` });

      as(consultant, "consultant");
      const base = { id: tgLead.id, expected_updated_at: tgLead.updated_at.toISOString(), owner_id: consultant, mobile: digits };
      const refused = await editLeadDetails(base);
      expect(refused).toMatchObject({ ok: false, collision: { customerId: past.id, canLink: true } });
      if (refused.ok) throw new Error("expected collision");
      expect(refused.error).toBe(`Matches Corliss Payne ${RUN}, lead ${pastLead.lead_ref}`);
      expect(await customerOf(tgLead.id)).toBe(tgCustomer.id);

      const linked = await editLeadDetails({ ...base, link_customer_id: past.id });
      expect(linked).toEqual({ ok: true });
      expect(await customerOf(tgLead.id)).toBe(past.id);
      const loser = await db.selectFrom("customers").select(["merged_into_id"]).where("id", "=", tgCustomer.id).executeTakeFirstOrThrow();
      expect(loser.merged_into_id).toBe(past.id);
      const survivor = await db.selectFrom("customers").select(["telegram_chat_id", "name"]).where("id", "=", past.id).executeTakeFirstOrThrow();
      expect(survivor).toEqual({ telegram_chat_id: `6${digits}`, name: `Corliss Payne ${RUN}` });
      const audit = await db.selectFrom("customer_merges").select(["source", "actor_id", "moved"]).where("merged_id", "=", tgCustomer.id).executeTakeFirstOrThrow();
      expect(audit).toMatchObject({ source: "link", actor_id: consultant });
      expect((audit.moved as { lead_ids: string[] }).lead_ids).toEqual([tgLead.id]);
    });

    it("refuses a consultant Link when both sides have jobs (Ask an admin) and saves nothing", async () => {
      const digits = mobile();
      const a = await customer(`Delphine Moss ${RUN}`, { mobile: digits });
      await order(a.id, (await lead(`Delphine Moss ${RUN}`, a.id, { status: "Closed – Won", stage: "Won" })).id, "deposit_received");
      const b = await customer(`Delphine M ${RUN}`, { mobile: mobile() });
      const bLead = await lead(`Delphine M ${RUN}`, b.id);
      await order(b.id, null);

      as(consultant, "consultant");
      const base = { id: bLead.id, expected_updated_at: bLead.updated_at.toISOString(), owner_id: consultant, mobile: digits };
      const refused = await editLeadDetails(base);
      expect(refused).toMatchObject({ ok: false, collision: { customerId: a.id, canLink: false } });
      if (refused.ok) throw new Error("expected collision");
      expect(refused.error).toBe(`Matches Delphine Moss ${RUN}, lead ${(await db.selectFrom("leads").select("lead_ref").where("customer_id", "=", a.id).executeTakeFirstOrThrow()).lead_ref}. Ask an admin to merge these customers.`);
      expect(refused).toMatchObject({ collision: { refusal: "Ask an admin to merge these customers." } });
      const forced = await editLeadDetails({ ...base, link_customer_id: a.id });
      expect(forced).toMatchObject({ ok: false, error: "Ask an admin to merge these customers." });
      expect(await customerOf(bLead.id)).toBe(b.id);
      const still = await db.selectFrom("customers").select(["merged_into_id", "mobile"]).where("id", "=", b.id).executeTakeFirstOrThrow();
      expect(still.merged_into_id).toBeNull();
      expect(still.mobile).not.toBe(digits);
    });
  });

  describe("admin collision without Link (merge rule)", () => {
    it("shows an admin the merge rule, never 'ask an admin'", async () => {
      const digits = mobile();
      const a = await customer(`Zoho Side A ${RUN}`, { mobile: digits });
      const b = await customer(`Zoho Side B ${RUN}`);
      const bLead = await lead(`Zoho Side B ${RUN}`, b.id);
      await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${a.id}::uuid,${`zc-a-${RUN}`},${admin}::uuid),(${b.id}::uuid,${`zc-b-${RUN}`},${admin}::uuid)`.execute(db);

      as(admin, "admin");
      const refused = await editLeadDetails({ id: bLead.id, expected_updated_at: bLead.updated_at.toISOString(), owner_id: consultant, mobile: digits });
      expect(refused).toMatchObject({ ok: false, collision: { customerId: a.id, canLink: false } });
      if (refused.ok) throw new Error("expected collision");
      expect(refused.error).toContain("both customers are linked to Zoho contacts");
      expect(refused.error).not.toMatch(/ask an admin/i);
      expect((refused as { collision?: { refusal?: string | null } }).collision?.refusal).toContain(`zc-a-${RUN}`);
      expect(await customerOf(bLead.id)).toBe(b.id);
    });
  });

  describe("format-only mobile differences are not a change (suppressed customer)", () => {
    // A live holder owns key K; a kept-separate (suppressed) customer stores the
    // same number bare. Saving the suppressed customer's own number in another
    // format must not "collide" with the holder, and it stays suppressed.
    async function suppressedPair() {
      const digits = mobile();
      const holder = await customer(`Key Holder ${RUN}`, { mobile: digits });
      const separate = trackCustomer(await db.insertInto("customers").values({
        name: `Kept Separate ${RUN}`, mobile: digits, mobile_key: digits, identity_suppressed: true,
        identity_note: "Kept separate (test)", created_by: admin,
      }).returning(["id", "updated_at"]).executeTakeFirstOrThrow());
      const formatted = `+65 ${digits.slice(0, 4)} ${digits.slice(4)}`;
      return { digits, holder, separate, formatted };
    }
    const identityOf = (id: string) => db.selectFrom("customers")
      .select(["mobile", "mobile_key", "identity_suppressed", "merged_into_id", "email"])
      .where("id", "=", id).executeTakeFirstOrThrow();

    it("quick edit of its lead saves with no collision", async () => {
      const { digits, separate, formatted } = await suppressedPair();
      const separateLead = await lead(`Kept Separate ${RUN}`, separate.id, { mobile: digits });
      as(consultant, "consultant");
      const saved = await quickEditLead({
        id: separateLead.id, expected_updated_at: separateLead.updated_at.toISOString(), owner_id: consultant,
        name: `Kept Separate ${RUN}`, funnel_stage: "Qualify Lead", contact_channel: "Other", source: "", primary_product: "",
        estimated_value_sgd: "", move_in_date: "", mobile: formatted, development: "Changed Estate",
      });
      expect(saved).toMatchObject({ ok: true });
      expect(await identityOf(separate.id)).toMatchObject({ mobile: digits, mobile_key: digits, identity_suppressed: true, merged_into_id: null });
      expect(await customerOf(separateLead.id)).toBe(separate.id);
    });

    it("booking as 'new' with the formatted number saves with no collision", async () => {
      const { digits, separate, formatted } = await suppressedPair();
      const separateLead = await lead(`Kept Separate ${RUN}`, separate.id, { mobile: digits });
      as(consultant, "consultant");
      const booked = await bookAppointment({
        lead_id: separateLead.id, consultant_id: consultant, date: "2026-12-21", time: "11:00", address: "1 Identity Way",
        customer: { mode: "new", name: `Kept Separate ${RUN}`, mobile: formatted },
      });
      expect(booked).toMatchObject({ ok: true });
      if (booked.ok) fixtureIds.appointments.add(booked.appointmentId);
      const appt = await db.selectFrom("appointments").select("customer_id").where("lead_id", "=", separateLead.id).executeTakeFirstOrThrow();
      expect(appt.customer_id).toBe(separate.id);
      expect(await identityOf(separate.id)).toMatchObject({ mobile: digits, identity_suppressed: true, merged_into_id: null });
    });

    it("consultation create (order customer step) saves with no collision", async () => {
      const { digits, separate, formatted } = await suppressedPair();
      const separateLead = await lead(`Kept Separate ${RUN}`, separate.id, { mobile: digits, stage: "Attend Appointment" });
      const appt = await appointment(separateLead.id, separate.id);
      const resolved = await db.transaction().execute((trx) => resolveOrderCustomer(
        trx, appt, undefined, { name: `Kept Separate ${RUN}`, mobile: formatted }, consultant, undefined, { actorRole: "consultant" },
      ));
      expect(resolved).toMatchObject({ customerId: separate.id, appointmentId: appt, leadId: separateLead.id });
      expect(await identityOf(separate.id)).toMatchObject({ mobile: digits, identity_suppressed: true, merged_into_id: null });
    });

    it("customer-page email-only edit saves with no collision", async () => {
      const { digits, separate } = await suppressedPair();
      as(consultant, "consultant");
      const saved = await updateCustomerContact({
        customer_id: separate.id, expected_updated_at: separate.updated_at.toISOString(),
        name: `Kept Separate ${RUN}`, mobile: digits, email: `separate-${RUN}@example.test`,
      });
      expect(saved).toMatchObject({ ok: true, customerId: separate.id });
      expect(await identityOf(separate.id)).toMatchObject({
        mobile: digits, mobile_key: digits, identity_suppressed: true, merged_into_id: null, email: `separate-${RUN}@example.test`,
      });
    });

    it("an untouched quick edit never rewrites the customer's mobile from a stale lead mirror", async () => {
      const customerDigits = mobile();
      const leadDigits = mobile();
      const mine = await customer(`Stale Mirror ${RUN}`, { mobile: customerDigits });
      const myLead = await lead(`Stale Mirror ${RUN}`, mine.id, { mobile: leadDigits });
      as(consultant, "consultant");
      const saved = await quickEditLead({
        id: myLead.id, expected_updated_at: myLead.updated_at.toISOString(), owner_id: consultant,
        name: `Stale Mirror ${RUN}`, funnel_stage: "Qualify Lead", contact_channel: "Other", source: "", primary_product: "",
        estimated_value_sgd: "", move_in_date: "", mobile: `+65 ${leadDigits}`, development: "Another Estate",
      });
      expect(saved).toMatchObject({ ok: true });
      expect(await identityOf(mine.id)).toMatchObject({ mobile: customerDigits, mobile_key: customerDigits });
    });

    it("rejects a non-numeric Telegram chat ID on the customer page with a readable error", async () => {
      const mine = await customer(`Bad Telegram ${RUN}`);
      const current = await db.selectFrom("customers").select("updated_at").where("id", "=", mine.id).executeTakeFirstOrThrow();
      as(consultant, "consultant");
      const result = await updateCustomerContact({
        customer_id: mine.id, expected_updated_at: current.updated_at.toISOString(), name: `Bad Telegram ${RUN}`, telegram_chat_id: "@handle",
      });
      expect(result).toEqual({ ok: false, error: "Telegram chat ID must be numeric" });
    });
  });

  describe("booking", () => {
    it("returns a collision for an existing customer that is not the lead's, and never repoints silently", async () => {
      const mine = await customer(`Esme Ravel ${RUN}`);
      const other = await customer(`Fenwick Oduya ${RUN}`);
      await lead(`Fenwick Oduya ${RUN}`, other.id, { status: "Closed – Won", stage: "Won" });
      const myLead = await lead(`Esme Ravel ${RUN}`, mine.id);
      as(consultant, "consultant");
      const result = await bookAppointment({
        lead_id: myLead.id, consultant_id: consultant, date: "2026-12-20", time: "10:00", address: "1 Identity Way",
        customer: { mode: "existing", customer_id: other.id },
      });
      expect(result).toMatchObject({ ok: false, collision: { customerId: other.id } });
      expect(await customerOf(myLead.id)).toBe(mine.id);
      const appointments = await db.selectFrom("appointments").select("id").where("lead_id", "=", myLead.id).execute();
      expect(appointments).toHaveLength(0);

      const booked = await bookAppointment({
        lead_id: myLead.id, consultant_id: consultant, date: "2026-12-20", time: "10:00", address: "1 Identity Way",
        customer: { mode: "existing", customer_id: mine.id },
      });
      expect(booked).toMatchObject({ ok: true });
      if (booked.ok) fixtureIds.appointments.add(booked.appointmentId);
      const appt = await db.selectFrom("appointments").select("customer_id").where("lead_id", "=", myLead.id).executeTakeFirstOrThrow();
      expect(appt.customer_id).toBe(mine.id);
    });
  });

  describe("admin merge", () => {
    it("moves leads, jobs (incl. a locked po_ready order) and appointments, and writes customer_merges", async () => {
      const a = await customer(`Gilda Rook ${RUN}`);
      const b = await customer(`Gilda Rook-Hale ${RUN}`);
      const aLead = await lead(`Gilda Rook ${RUN}`, a.id, { stage: "Attend Appointment" });
      const bLead = await lead(`Gilda Rook-Hale ${RUN}`, b.id, { stage: "Attend Appointment" });
      const aAppt = await appointment(aLead.id, a.id);
      const bAppt = await appointment(bLead.id, b.id);
      const aOrder = await order(a.id, aLead.id, "order_recorded");
      const bOrder = await order(b.id, bLead.id, "po_ready");

      as(consultant, "consultant");
      const consultantPreview = await previewCustomerMerge({ aId: a.id, bId: b.id });
      expect(consultantPreview.ok).toBe(true);
      as(admin, "admin");
      // Phase 18B: the two live leads merge into enquiries of one lead, which
      // cannot hold two scheduled appointments — the preview says so up front.
      const blocked = await previewCustomerMerge({ aId: a.id, bId: b.id });
      if (!blocked.ok) throw new Error(blocked.error);
      expect(blocked.plan.refusal).toBe("Both customers' leads have a scheduled appointment. Cancel or complete one before merging them.");
      await db.updateTable("appointments").set({ status: "completed" }).where("id", "=", bAppt).execute();
      const preview = await previewCustomerMerge({ aId: a.id, bId: b.id });
      if (!preview.ok) throw new Error(preview.error);
      expect(preview.plan.refusal).toBeNull();
      const result = await mergeCustomers({ aId: a.id, bId: b.id, fingerprint: preview.plan.fingerprint });
      expect(result).toMatchObject({ ok: true, customerId: preview.plan.survivorId });
      const survivor = preview.plan.survivorId;
      const loser = preview.plan.loserId;
      for (const leadId of [aLead.id, bLead.id]) expect(await customerOf(leadId)).toBe(survivor);
      const orders = await db.selectFrom("orders").select("customer_id").where("id", "in", [aOrder, bOrder]).execute();
      expect(orders.every((row) => row.customer_id === survivor)).toBe(true);
      const appts = await db.selectFrom("appointments").select("customer_id").where("id", "in", [aAppt, bAppt]).execute();
      expect(appts.every((row) => row.customer_id === survivor)).toBe(true);
      const audit = await db.selectFrom("customer_merges").select(["survivor_id", "source", "actor_id"]).where("merged_id", "=", loser).executeTakeFirstOrThrow();
      expect(audit).toEqual({ survivor_id: survivor, source: "admin", actor_id: admin });
      // A merged customer is read-only: a contact edit on it is refused readably.
      const edit = await updateCustomerContact({ customer_id: loser, expected_updated_at: new Date().toISOString(), name: "x" });
      expect(edit).toMatchObject({ ok: false, error: "This customer has been merged. Open the surviving customer instead." });
    });

    it("clears the survivor's suppression when the merged customer was the only live holder of its key", async () => {
      const digits = mobile();
      // Older (so it survives on the oldest rule) and kept separate from the live holder.
      const kept = trackCustomer(await db.insertInto("customers").values({
        name: `Merge Kept ${RUN}`, mobile: digits, mobile_key: digits, identity_suppressed: true,
        identity_note: "Kept separate (test)", created_by: admin,
      }).returning("id").executeTakeFirstOrThrow());
      const holder = await customer(`Merge Holder ${RUN}`, { mobile: digits });
      as(admin, "admin");
      const preview = await previewCustomerMerge({ aId: kept.id, bId: holder.id });
      if (!preview.ok) throw new Error(preview.error);
      expect(preview.plan.survivorId).toBe(kept.id);
      expect(preview.plan).toMatchObject({ survivorMobile: digits, loserMobile: digits });
      const merged = await mergeCustomers({ aId: kept.id, bId: holder.id, fingerprint: preview.plan.fingerprint });
      expect(merged).toMatchObject({ ok: true, customerId: kept.id });
      const survivor = await db.selectFrom("customers").select(["identity_suppressed", "identity_note", "mobile_key"]).where("id", "=", kept.id).executeTakeFirstOrThrow();
      expect(survivor).toEqual({ identity_suppressed: false, identity_note: null, mobile_key: digits });
    });

    it("gives the survivor the loser's key when it stores the same number without one", async () => {
      const digits = mobile();
      const keyless = await customer(`Merge Keyless ${RUN}`, { mobile: `+65 ${digits}`, keyed: false });
      const keyed = await customer(`Merge Keyed ${RUN}`, { mobile: digits });
      as(admin, "admin");
      const preview = await previewCustomerMerge({ aId: keyless.id, bId: keyed.id });
      if (!preview.ok) throw new Error(preview.error);
      expect(preview.plan.survivorId).toBe(keyless.id);
      expect(await mergeCustomers({ aId: keyless.id, bId: keyed.id, fingerprint: preview.plan.fingerprint })).toMatchObject({ ok: true });
      const survivor = await db.selectFrom("customers").select(["mobile", "mobile_key"]).where("id", "=", keyless.id).executeTakeFirstOrThrow();
      // The survivor keeps its own mobile text (never overwritten) and gains the matching key.
      expect(survivor).toEqual({ mobile: `+65 ${digits}`, mobile_key: digits });
    });

    it("refuses a merge failing rule A-Z and names both Zoho contacts", async () => {
      const zora = await customer(`Hesper Quill ${RUN}`);
      const bram = await customer(`Ivo Lantern ${RUN}`);
      await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${zora.id}::uuid,${`zc-alpha-${RUN}`},${admin}::uuid)`.execute(db);
      const bramOrder = await order(bram.id, null, "deposit_received");
      await sql`
        insert into public.order_quotations(id,order_id,crm_quote_key,issue_date,quoted_total_cents,revision,created_by,updated_by,zoho_contact_id)
        values (gen_random_uuid(),${bramOrder}::uuid,${`IDT-Q-${RUN}`},now(),240000,1,${admin}::uuid,${admin}::uuid,${`zc-beta-${RUN}`})
      `.execute(db);
      as(admin, "admin");
      const result = await mergeCustomers({ aId: zora.id, bId: bram.id });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected refusal");
      expect(result.error).toBe(
        `Cannot merge: Hesper Quill ${RUN} is linked to Zoho contact zc-alpha-${RUN}, but quotes or orders reference Zoho contact zc-beta-${RUN}. Every quote and order must use the surviving customer's Zoho contact.`,
      );
      const merges = await db.selectFrom("customer_merges").select("id").where("merged_id", "in", [zora.id, bram.id]).execute();
      expect(merges).toHaveLength(0);
    });

    it("refuses rule A-Z readably when the survivor has no Zoho contact", async () => {
      const unlinked = await customer(`Merge Unlinked ${RUN}`);
      const quoted = await customer(`Merge Quoted ${RUN}`);
      // Neither side is Zoho-linked, so the side with the job survives.
      const quotedOrder = await order(quoted.id, null, "deposit_received");
      await sql`
        insert into public.order_quotations(id,order_id,crm_quote_key,issue_date,quoted_total_cents,revision,created_by,updated_by,zoho_contact_id)
        values (gen_random_uuid(),${quotedOrder}::uuid,${`IDT-QN-${RUN}`},now(),240000,1,${admin}::uuid,${admin}::uuid,${`zc-gamma-${RUN}`})
      `.execute(db);
      as(admin, "admin");
      const result = await mergeCustomers({ aId: unlinked.id, bId: quoted.id });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected refusal");
      expect(result.error).toBe(
        `Cannot merge: Merge Quoted ${RUN} has no Zoho contact, but quotes or orders reference Zoho contact zc-gamma-${RUN}. Every quote and order must use the surviving customer's Zoho contact.`,
      );
      expect(result.error).not.toContain("(none)");
      const merges = await db.selectFrom("customer_merges").select("id").where("merged_id", "in", [unlinked.id, quoted.id]).execute();
      expect(merges).toHaveLength(0);
    });
  });

  describe("Past customer badge (one bounded query)", () => {
    it("marks a lead with an Order in an earlier enquiry, never for its current one", async () => {
      const c = await customer(`Rowan Elbury ${RUN}`);
      const wonLead = await lead(`Rowan Elbury ${RUN}`, c.id, { status: "Closed – Won", stage: "Won" });
      await order(c.id, wonLead.id, "deposit_received");
      const fresh = await customer(`Sable Imrie ${RUN}`);
      const freshLead = await lead(`Sable Imrie ${RUN}`, fresh.id);
      await order(fresh.id, freshLead.id, "order_recorded");
      const unlinked = await customer(`Tamsin Quarry ${RUN}`);
      const unlinkedLead = await lead(`Tamsin Quarry ${RUN}`, unlinked.id);
      await order(unlinked.id, null, "completed");

      // Phase 18 §F: the Order in the lead's current enquiry is not "past".
      expect(await loadPastCustomers(db, [wonLead.id, freshLead.id, unlinkedLead.id])).toEqual(new Map());
      // A new enquiry (reopen) leaves the Order in an earlier one.
      for (const id of [wonLead.id, freshLead.id]) {
        await sql`update public.leads set cycle = cycle + 1, funnel_stage = 'Qualify Lead', closure_reason = null where id = ${id}::uuid`.execute(db);
      }
      const past = await loadPastCustomers(db, [wonLead.id, freshLead.id, unlinkedLead.id]);
      // A quote in an earlier enquiry never counts; a job with no lead link
      // belongs to no enquiry and does not count either.
      expect([...past.keys()]).toEqual([wonLead.id]);
      expect(past.get(wonLead.id)).toBe(c.id);
      expect(await loadPastCustomers(db, [])).toEqual(new Map());
    });
  });

  describe("customer page contact edit", () => {
    it("saves the contact, mirrors name/mobile onto unarchived leads, and refuses a colliding mobile", async () => {
      const taken = await customer(`Juno Pike ${RUN}`);
      const mine = await customer(`Kit Marrow ${RUN}`);
      const myLead = await lead(`Kit Marrow ${RUN}`, mine.id);
      const current = await db.selectFrom("customers").select("updated_at").where("id", "=", mine.id).executeTakeFirstOrThrow();
      as(consultant, "consultant");
      const fresh = mobile();
      const saved = await updateCustomerContact({ customer_id: mine.id, expected_updated_at: current.updated_at.toISOString(), name: `Kit Marrow-Lowe ${RUN}`, mobile: fresh });
      expect(saved).toMatchObject({ ok: true, customerId: mine.id });
      const row = await db.selectFrom("customers").select(["name", "mobile_key"]).where("id", "=", mine.id).executeTakeFirstOrThrow();
      expect(row).toEqual({ name: `Kit Marrow-Lowe ${RUN}`, mobile_key: fresh });
      const mirrored = await db.selectFrom("leads").select(["name", "mobile"]).where("id", "=", myLead.id).executeTakeFirstOrThrow();
      expect(mirrored.name).toBe(`Kit Marrow-Lowe ${RUN}`);

      const after = await db.selectFrom("customers").select("updated_at").where("id", "=", mine.id).executeTakeFirstOrThrow();
      const clash = await updateCustomerContact({ customer_id: mine.id, expected_updated_at: after.updated_at.toISOString(), name: `Kit Marrow-Lowe ${RUN}`, mobile: taken.mobile });
      expect(clash).toMatchObject({ ok: false, collision: { customerId: taken.id } });
      const unchanged = await db.selectFrom("customers").select("mobile_key").where("id", "=", mine.id).executeTakeFirstOrThrow();
      expect(unchanged.mobile_key).toBe(fresh);
    });
  });

  describe.skipIf(enforce)("repair script (steps 1 and 2)", () => {
    let reportDir: string;
    beforeAll(async () => {
      reportDir = await fs.mkdtemp(path.join(os.tmpdir(), "phase18-repair-test-"));
    });

    it("step 1: dry run → execute honours edited cells (keep separate respected, removed row skipped) → re-run 0", async () => {
      // Bring earlier state to 0 first so this test's rows are the only work.
      settle("1", reportDir);
      const digits = mobile();
      const survivor = await customer(`Lorna Vesk`, { mobile: digits, keyed: false });
      const sameA = await customer(`Lorna V`, { mobile: `+65 ${digits}`, keyed: false });
      const sameB = await customer(`Lorna Vesk-Ady`, { mobile: `${digits.slice(0, 4)}-${digits.slice(4)}`, keyed: false });
      const different = await customer(`Mattias Orrin`, { mobile: digits, keyed: false });
      // Survivor ranking: most jobs wins.
      await order(survivor.id, null);

      const dry = repair(["--step", "1"], reportDir);
      expect(dry).toMatch(/Dry run: \d+ planned changes/);
      const file = path.join(reportDir, "step-1-report.md");
      let report = await fs.readFile(file, "utf8");
      expect(report).toContain(`| S1-${sameA.id} | auto:merge |`);
      expect(report).toContain(`| S1-${sameB.id} | auto:merge |`);
      expect(report).toContain(`| S1-${different.id} | auto:keep-separate |`);
      // Operator edits: keep sameA separate after all; remove sameB's row.
      report = report.replace(`| S1-${sameA.id} | auto:merge |`, `| S1-${sameA.id} | keep-separate |`);
      report = report.split("\n").filter((line) => !line.startsWith(`| S1-${sameB.id} `)).join("\n");
      await fs.writeFile(file, report);

      const executed = repair(["--step", "1", "--execute", "--yes"], reportDir);
      expect(executed).toContain("Committed.");
      const rows = await db.selectFrom("customers").select(["id", "merged_into_id", "identity_suppressed", "identity_note", "mobile_key"])
        .where("id", "in", [survivor.id, sameA.id, sameB.id, different.id]).execute();
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(survivor.id)).toMatchObject({ merged_into_id: null, identity_suppressed: false, mobile_key: digits });
      expect(byId.get(sameA.id)).toMatchObject({ merged_into_id: null, identity_suppressed: true });
      expect(byId.get(sameA.id)?.identity_note).toContain(`Kept separate from Lorna Vesk`);
      expect(byId.get(different.id)).toMatchObject({ merged_into_id: null, identity_suppressed: true });
      // Removed from the report → undecided → untouched.
      expect(byId.get(sameB.id)).toMatchObject({ merged_into_id: null, identity_suppressed: false });
      expect(executed).toContain("missing from the report (undecided)");

      // A fresh dry run (default cells) then execute merges the remaining row; then 0 changes.
      repair(["--step", "1"], reportDir);
      repair(["--step", "1", "--execute", "--yes"], reportDir);
      expect((await db.selectFrom("customers").select("merged_into_id").where("id", "=", sameB.id).executeTakeFirstOrThrow()).merged_into_id).toBe(survivor.id);
      expect(repair(["--step", "1"], reportDir)).toMatch(/Dry run: 0 planned changes/);
    }, 120_000);

    it("step 2: every lead gets a customer (match, new, different name → separate), re-run 0", async () => {
      settle("1", reportDir);
      settle("2", reportDir);
      const digits = mobile();
      const holder = await customer(`Nell Sorrow`, { mobile: digits });
      const match = await lead(`Nell S`, null, { mobile: `+65 ${digits}`, status: "Closed – Lost", stage: "Lost" });
      const mismatch = await lead(`Pavel Hurst`, null, { mobile: digits });
      const fresh = await lead(`Quilla Doe`, null, { mobile: mobile() });

      expect(repair(["--step", "2"], reportDir)).toMatch(/Dry run: \d+ planned changes/);
      const report = await fs.readFile(path.join(reportDir, "step-2-report.md"), "utf8");
      expect(report).toContain(`| S2-${mismatch.id}-mobile-name-differs | auto:new-customer |`);
      expect(report).not.toContain(match.id);
      const executed = repair(["--step", "2", "--execute", "--yes"], reportDir);
      expect(executed).toContain("leads_without_customer: 0");
      expect(await customerOf(match.id)).toBe(holder.id);
      const separate = await db.selectFrom("customers").select(["identity_suppressed", "name"]).where("id", "=", (await customerOf(mismatch.id))!).executeTakeFirstOrThrow();
      expect(separate).toEqual({ identity_suppressed: true, name: `Pavel Hurst` });
      const created = await db.selectFrom("customers").select(["identity_suppressed", "name"]).where("id", "=", (await customerOf(fresh.id))!).executeTakeFirstOrThrow();
      expect(created).toEqual({ identity_suppressed: false, name: `Quilla Doe` });
      expect(repair(["--step", "2"], reportDir)).toMatch(/Dry run: 0 planned changes/);
    }, 120_000);

    it("step 2: a Telegram-only lead links to the kept-separate customer holding that chat", async () => {
      settle("1", reportDir);
      settle("2", reportDir);
      const chat = `4${mobile()}`;
      const kept = trackCustomer(await db.insertInto("customers").values({
        name: `Chat Keeper`, mobile: mobile(), telegram_chat_id: chat, identity_suppressed: true,
        identity_note: "Kept separate (test)", created_by: admin,
      }).returning("id").executeTakeFirstOrThrow());
      await sql`update public.customers set mobile_key = right(regexp_replace(mobile, '[^0-9]', '', 'g'), 8) where id = ${kept.id}::uuid`.execute(db);
      const chatLead = await lead(`Chat Keeper`, null, { telegram: chat });
      const executed = settle("2", reportDir);
      expect(executed).toContain("Committed.");
      expect(await customerOf(chatLead.id)).toBe(kept.id);
      const counts = await db.selectFrom("customers").select("id").where("telegram_chat_id", "=", chat).execute();
      expect(counts).toHaveLength(1);
    }, 120_000);

    it("step 2: unclean post-checks roll back and exit non-zero", async () => {
      settle("1", reportDir);
      settle("2", reportDir);
      // A lead whose appointments point at different customers is a "skip"
      // row: it stays without a customer, so step 2 is not clean.
      const a = await customer(`Conflict A ${RUN}`);
      const b = await customer(`Conflict B ${RUN}`);
      const conflicted = await lead(`Conflict ${RUN}`, null, { mobile: mobile() });
      await appointment(conflicted.id, a.id);
      const cancelled = await db.insertInto("appointments").values({
        lead_id: conflicted.id, customer_id: b.id, scheduled_at: new Date(Date.now() - 7 * 86_400_000), duration_mins: 90,
        address: "1 Identity Way", status: "cancelled", created_by: consultant,
      } as never).returning("id").executeTakeFirstOrThrow();
      fixtureIds.appointments.add(cancelled.id as string);
      const linkable = await lead(`Linkable ${RUN}`, null, { mobile: mobile() });

      repair(["--step", "2"], reportDir);
      let failure: unknown;
      try {
        repair(["--step", "2", "--execute", "--yes"], reportDir);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeDefined();
      expect(String((failure as { stderr?: string }).stderr)).toContain("Step 2 post-checks are not clean; rolled back");
      // Rolled back: the lead that would have been linked was not.
      expect(await customerOf(linkable.id)).toBeNull();

      // Restore a consistent state so later runs (and the enforce preflight) settle.
      await db.updateTable("appointments").set({ customer_id: a.id }).where("id", "=", cancelled.id as string).execute();
      await db.updateTable("leads").set({ customer_id: a.id }).where("id", "=", conflicted.id).execute();
      settle("2", reportDir);
      expect(await customerOf(linkable.id)).not.toBeNull();
    }, 120_000);
  });
});

// Dry run (writes the report with default cells) then execute it.
function settle(step: string, reportDir?: string): string {
  repair(["--step", step], reportDir);
  return repair(["--step", step, "--execute", "--yes"], reportDir);
}

function repair(args: string[], reportDir?: string): string {
  const dir = reportDir ?? path.join(os.tmpdir(), `phase18-repair-enforce-${RUN}`);
  return execFileSync("npx", ["tsx", "scripts/phase18-repair.ts", ...args, "--db-url", url!, "--report-dir", dir], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
