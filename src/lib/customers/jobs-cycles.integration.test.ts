// Phase 18B jobs/cycles against the real disposable local Postgres. Run after
// the local cluster has the 18B migrations:
//   JOBS_CYCLES_TEST_DATABASE_URL=postgresql://127.0.0.1:55439/drapeworks_priority_local \
//     npx vitest run src/lib/customers/jobs-cycles.integration.test.ts
// This suite is NOT rollback-only: it COMMITS synthetic fixtures (invented
// names, no mobiles) and runs scripts/phase18-repair.ts --execute against the
// local cluster, so re-seed the browser fixtures afterwards if you need them.
// Only the E-S7 deposit cases run inside a rolled-back transaction.
// orders_derive_lead: at start the suite restores the state the applied
// migrations imply (enabled once 20261214111100 is recorded) and runs with
// derive ENABLED, as production will; tests that need it off switch it in a
// try/finally (withDerive) so a failure can never leave it disabled.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Run 3 action tests (Reopen) run outside a Next request.
const session = vi.hoisted(() => ({ current: null as null | { user: { id: string }; profile: { role: string } } }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: async (roles: string[]) => {
    if (!session.current || !roles.includes(session.current.profile.role)) throw new Error("Forbidden");
    return session.current;
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: vi.fn(), unsyncAppointment: vi.fn() }));

import { db } from "@/lib/db/kysely";
import { reopenLead } from "@/lib/actions/leads";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { loadCurrentQuotesByLead } from "@/lib/leads/current-quotes";
import { loadLeadJobs } from "@/lib/leads/enquiries";
import { loadEarlierQuoteNotes } from "@/lib/leads/legacy-quotes";
import { loadCustomerEnquiryGroups } from "./enquiry-groups";
import { toSgDate } from "@/lib/leads/sg-date";
import { finaliseDraftJobLead, findSubmittedJob, isSubmissionKeyConflict, resolveJobLead, type JobLeadInput } from "@/lib/orders/entry";
import { EntryRefusalError } from "@/lib/orders/entry-error";
import { loadJobQuoteFacts, quoteDateFacts } from "@/lib/orders/quote-facts";
import { mergeLeadsIntoCycles } from "./lead-merge";
import { executeMerge, linkAllowed, planMerge } from "./merge";
import { down as enforceDown, phase18bGuardStatements, up as enforceUp } from "../../../data/migrations/20261214111300_jobs_cycles_enforce";

const url = process.env.JOBS_CYCLES_TEST_DATABASE_URL;
const repoRoot = path.resolve(__dirname, "../../..");
const RUN = randomUUID().slice(0, 6);
const admin = randomUUID();
const consultant = randomUUID();
const ops = randomUUID();
let seq = Math.floor(Math.random() * 400_000) + 100_000;
let deriveWasEnabled = false;
let guardWasPresent = false;

type LeadState = {
  funnel_stage: string;
  lead_status: string;
  last_outcome: string | null;
  closure_reason: string | null;
  cycle: number;
  merged_into_lead_id: string | null;
  is_archived: boolean;
};

async function profile(id: string, role: string) {
  await sql`insert into auth.users(id,email) values(${id}::uuid,${`cycles-${id}@example.test`})`.execute(db);
  await sql`delete from public.profiles where id=${id}::uuid`.execute(db);
  await sql`insert into public.profiles(id,email,role,full_name,is_active) values(${id}::uuid,${`cycles-${id}@example.test`},${role},${`Cycles ${role} ${RUN}`},true)`.execute(db);
}

async function customer(name: string, values: { mobile?: string | null; telegram?: string | null } = {}) {
  const id = randomUUID();
  await sql`
    insert into public.customers(id,name,mobile,mobile_key,telegram_chat_id,created_by)
    values (${id}::uuid,${`${name} ${RUN}`},${values.mobile ?? null},null,${values.telegram ?? null},${admin}::uuid)
  `.execute(db);
  return id;
}

// Phase 18D: the customer is the lead's identity, so a fixture lead names only
// its customer; it carries no name, mobile or Telegram chat of its own.
async function lead(customerId: string, values: {
  stage?: string;
  closure?: string | null;
  cycle?: number;
  outcome?: string | null;
  owner?: string;
  /** Insert archived: with the enforce migration a customer has one live lead. */
  archived?: boolean;
} = {}) {
  const id = randomUUID();
  const stage = values.stage ?? "Qualify Lead";
  await sql`
    insert into public.leads(id,lead_ref,contact_channel,lead_status,funnel_stage,closure_reason,customer_id,owner_id,assigned_consultant_id,first_initiated_at,is_archived)
    values (${id}::uuid,${`JCT-${RUN}-${seq++}`},'Other','Active',${stage},${values.closure ?? null},${customerId}::uuid,${values.owner ?? consultant}::uuid,${values.owner ?? consultant}::uuid,now() - interval '30 days',${values.archived ?? false})
  `.execute(db);
  if ((values.cycle ?? 1) !== 1) {
    await sql`update public.leads set cycle=${values.cycle} where id=${id}::uuid`.execute(db);
  }
  if (values.outcome !== undefined) {
    await sql`update public.leads set last_outcome=${values.outcome} where id=${id}::uuid`.execute(db);
  }
  return id;
}

async function order(customerId: string, leadId: string | null, values: {
  status?: string;
  createdAt?: Date;
  leadCycle?: number;
  draft?: boolean;
  price?: number;
  deposit?: number;
} = {}) {
  const id = randomUUID();
  const n = seq++;
  const display = `JCT-${RUN}-${n}`;
  const base = {
    id,
    display,
    seq: n,
    customerId,
    leadId,
    status: values.status ?? "order_recorded",
    createdAt: values.createdAt ?? new Date(),
    price: values.price ?? 240000,
    deposit: values.deposit ?? 0,
    draft: values.draft ?? false,
  };
  if (values.leadCycle === undefined) {
    await sql`
      insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,current_status,price_quoted_cents,deposit_cents,development,site_address,is_draft,created_at)
      values (${base.id}::uuid,'',2097,${base.seq},${base.customerId}::uuid,${consultant}::uuid,${base.leadId}::uuid,${base.status},${base.price},${base.deposit},'Fixture Estate','1 Fixture Way',${base.draft},${base.createdAt})
    `.execute(db);
  } else {
    await sql`
      insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,lead_cycle,current_status,price_quoted_cents,deposit_cents,development,site_address,is_draft,created_at)
      values (${base.id}::uuid,'',2097,${base.seq},${base.customerId}::uuid,${consultant}::uuid,${base.leadId}::uuid,${values.leadCycle},${base.status},${base.price},${base.deposit},'Fixture Estate','1 Fixture Way',${base.draft},${base.createdAt})
    `.execute(db);
  }
  // orders_assign_display_id overwrites display_id/seq_year/seq_num on every
  // insert, so the real display id must be read back.
  const assigned = await sql<{ display_id: string }>`
    select display_id from public.orders where id=${id}::uuid
  `.execute(db);
  return { id, display: assigned.rows[0]?.display_id ?? display };
}

async function statusEvent(orderId: string, status: string, note: string) {
  await sql`
    insert into public.order_status_events(order_id,status,note,created_by)
    values (${orderId}::uuid,${status},${note},${consultant}::uuid)
  `.execute(db);
}

async function declineOrder(orderId: string, currentStatus: string, reason: string, note = "fixture decline") {
  await statusEvent(orderId, currentStatus, `same-status note before ${note}`);
  await sql`
    update public.orders
       set declined_at=now(),declined_by=${consultant}::uuid,declined_reason=${reason},declined_note=${note}
     where id=${orderId}::uuid
  `.execute(db);
}

async function leadState(leadId: string): Promise<LeadState> {
  const result = await sql<LeadState>`
    select funnel_stage,lead_status,last_outcome,closure_reason,cycle,merged_into_lead_id,is_archived
      from public.leads where id=${leadId}::uuid
  `.execute(db);
  return result.rows[0];
}

async function setDeriveEnabled(enabled: boolean) {
  await sql`alter table public.orders ${sql.raw(enabled ? "enable" : "disable")} trigger orders_derive_lead`.execute(db);
}

async function deriveEnabled(): Promise<boolean> {
  const trigger = await sql<{ enabled: boolean }>`
    select tgenabled <> 'D' as enabled from pg_trigger where tgname = 'orders_derive_lead'
  `.execute(db);
  if (!trigger.rows[0]) throw new Error("orders_derive_lead is missing; apply the 18B migrations first");
  return Boolean(trigger.rows[0].enabled);
}

/** Run fn with the derive trigger switched, restoring the previous state in finally (E-S8). */
async function withDerive<T>(enabled: boolean, fn: () => Promise<T>): Promise<T> {
  const before = await deriveEnabled();
  await setDeriveEnabled(enabled);
  try {
    return await fn();
  } finally {
    await setDeriveEnabled(before);
  }
}

async function stageEventCount(leadId: string, kind?: string): Promise<number> {
  const result = kind
    ? await sql<{ count: number }>`select count(*)::int as count from public.lead_stage_events where lead_id=${leadId}::uuid and kind=${kind}`.execute(db)
    : await sql<{ count: number }>`select count(*)::int as count from public.lead_stage_events where lead_id=${leadId}::uuid`.execute(db);
  return result.rows[0]?.count ?? 0;
}

async function dbNow(): Promise<Date> {
  return (await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db)).rows[0].now;
}

const mergeInto = (survivorId: string, loserId: string) => db.transaction().execute((trx) =>
  mergeLeadsIntoCycles(trx, { survivorId, loserIds: [loserId], actorId: admin, source: "user" }));

// The 18B enforce migration (20261214111300) forbids the states the repair
// window had: two live leads per customer, lead-less jobs awaiting step 4.
// Describes that model that window call this first: when the migration is
// applied they run under its down(), and its up() is re-applied afterwards —
// whose preflight then also proves they left no blocking rows behind.
function preEnforceWindow() {
  const migrationDb = () => db as unknown as Kysely<unknown>;
  let lifted = false;
  beforeAll(async () => {
    const applied = await sql<{ applied: boolean }>`
      select exists(select 1 from public.kysely_migration where name = '20261214111300_jobs_cycles_enforce') as applied
    `.execute(db);
    if (applied.rows[0]?.applied) {
      await enforceDown(migrationDb());
      lifted = true;
    }
  }, 60_000);
  afterAll(async () => {
    if (lifted) await enforceUp(migrationDb());
  }, 60_000);
}

function repair(args: string[], reportDir: string): string {
  const dbUrl = args.includes("--db-url") ? [] : ["--db-url", url!];
  return execFileSync("npx", ["tsx", "scripts/phase18-repair.ts", ...args, ...dbUrl, "--report-dir", reportDir], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function settle(step: string, reportDir: string): string {
  repair(["--step", step], reportDir);
  const rehearsal = repair(["--step", step, "--rehearse"], reportDir);
  expect(rehearsal).toContain("Rehearsal complete; rolling back");
  return repair(["--step", step, "--execute", "--yes"], reportDir);
}

describe.skipIf(!url)("Phase 18B jobs and cycles against real Postgres", () => {
  beforeAll(async () => {
    const u = new URL(url!);
    if (u.hostname !== "127.0.0.1" || u.port !== "55439" || u.pathname !== "/drapeworks_priority_local") {
      throw new Error("Refusing non-disposable database");
    }
    process.env.DATABASE_URL = url;
    await profile(admin, "admin");
    await profile(consultant, "consultant");
    await profile(ops, "ops");
    // E-S8: the trigger's expected state follows the applied migrations, so a
    // run killed mid-way (trigger left disabled) is repaired here, not trusted.
    const enableApplied = await sql<{ applied: boolean }>`
      select exists(select 1 from public.kysely_migration where name = '20261214111100_enable_lead_derive') as applied
    `.execute(db);
    deriveWasEnabled = Boolean(enableApplied.rows[0]?.applied);
    if ((await deriveEnabled()) !== deriveWasEnabled) await setDeriveEnabled(deriveWasEnabled);
    expect(await deriveEnabled()).toBe(deriveWasEnabled);
    const guard = await sql<{ present: boolean }>`
      select exists(select 1 from pg_trigger where tgname = 'leads_guard_job_stage') as present
    `.execute(db);
    guardWasPresent = Boolean(guard.rows[0]?.present);
    await setDeriveEnabled(true);
  }, 120_000);

  afterAll(async () => {
    try {
      if (!guardWasPresent) await sql`drop trigger if exists leads_guard_job_stage on public.leads`.execute(db);
    } finally {
      try {
        await setDeriveEnabled(deriveWasEnabled);
      } finally {
        await db.destroy();
      }
    }
  });

  describe("cycle stamping", () => {
    it("stamps all five child tables and orders, and never overwrites an explicit cycle", async () => {
      const c = await customer("Stamping");
      const l = await lead(c, { cycle: 2 });

      const stageEvent = await sql<{ cycle: number | null; kind: string }>`
        insert into public.lead_stage_events(lead_id,from_stage,to_stage,changed_at,source)
        values (${l}::uuid,null,'Qualify Lead',now(),'user')
        returning cycle,kind
      `.execute(db);
      expect(stageEvent.rows[0]).toMatchObject({ cycle: 2, kind: "stage" });

      const explicit = await sql<{ cycle: number | null }>`
        insert into public.lead_stage_events(lead_id,from_stage,to_stage,changed_at,source,cycle)
        values (${l}::uuid,null,'Qualify Lead',now(),'user',7)
        returning cycle
      `.execute(db);
      expect(explicit.rows[0]?.cycle).toBe(7);

      const interaction = await sql<{ cycle: number | null }>`
        insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type,channel)
        values (${l}::uuid,now(),'Outbound','Follow-Up','Other')
        returning cycle
      `.execute(db);
      expect(interaction.rows[0]?.cycle).toBe(2);

      const appointment = await sql<{ id: string; cycle: number | null }>`
        insert into public.appointments(lead_id,customer_id,scheduled_at,duration_mins,address,created_by)
        values (${l}::uuid,${c}::uuid,now() + interval '7 days',90,'1 Fixture Way',${consultant}::uuid)
        returning id,cycle
      `.execute(db);
      expect(appointment.rows[0]?.cycle).toBe(2);

      const appointmentEvent = await sql<{ cycle: number | null }>`
        insert into public.appointment_events(appointment_id,lead_id,event_type,scheduled_at,created_by)
        values (${appointment.rows[0].id}::uuid,${l}::uuid,'booked',now() + interval '7 days',${consultant}::uuid)
        returning cycle
      `.execute(db);
      expect(appointmentEvent.rows[0]?.cycle).toBe(2);

      const baseline = await sql<{ cycle: number | null }>`
        insert into public.lead_import_baselines(lead_id,as_of,unanswered_followups)
        values (${l}::uuid,now(),0)
        returning cycle
      `.execute(db);
      expect(baseline.rows[0]?.cycle).toBe(2);
      // Like the import, refresh the rollups after writing a baseline, so this
      // committed fixture never fails verify-phase18b-migrations' no-op check.
      await sql`select public.refresh_lead_interaction_state(${l}::uuid)`.execute(db);

      const job = await order(c, l);
      const jobCycle = await sql<{ lead_cycle: number | null }>`select lead_cycle from public.orders where id=${job.id}::uuid`.execute(db);
      expect(jobCycle.rows[0]?.lead_cycle).toBe(2);
    });

    it("links a locked order under the lead-link actor without tripping the lock trigger", async () => {
      const c = await customer("Locked Link");
      const l = await lead(c);
      const locked = await order(c, null, { status: "po_ready" });
      await db.transaction().execute(async (trx) => {
        await sql`select set_config('app.lead_link_actor', ${consultant}, true)`.execute(trx);
        await sql`update public.orders set lead_id=${l}::uuid where id=${locked.id}::uuid`.execute(trx);
      });
      const row = await sql<{ lead_id: string | null; lead_cycle: number | null }>`
        select lead_id,lead_cycle from public.orders where id=${locked.id}::uuid
      `.execute(db);
      expect(row.rows[0]).toEqual({ lead_id: l, lead_cycle: 1 });
    });

    it("restamps a normal lead move and accepts a same-cycle-number move", async () => {
      const c = await customer("Move Stamping");
      const first = await lead(c);
      // One live lead per customer: the move targets are archived leads.
      const second = await lead(c, { cycle: 2, archived: true });
      const alsoSecondCycle = await lead(c, { cycle: 2, archived: true });
      const job = await order(c, first);
      await sql`update public.orders set lead_id=${second}::uuid where id=${job.id}::uuid`.execute(db);
      let row = await sql<{ lead_cycle: number | null }>`select lead_cycle from public.orders where id=${job.id}::uuid`.execute(db);
      expect(row.rows[0]?.lead_cycle).toBe(2);

      await sql`update public.orders set lead_id=${alsoSecondCycle}::uuid where id=${job.id}::uuid`.execute(db);
      row = await sql<{ lead_cycle: number | null }>`select lead_cycle from public.orders where id=${job.id}::uuid`.execute(db);
      expect(row.rows[0]?.lead_cycle).toBe(2);
    });
  });

  describe("appointment integrity", () => {
    it("enforces one scheduled appointment per lead across enquiry cycles", async () => {
      const c = await customer("Appointment Integrity");
      const l = await lead(c, { cycle: 2 });
      await expect(db.transaction().execute(async (trx) => {
        await sql`
          insert into public.appointments(lead_id,customer_id,cycle,scheduled_at,duration_mins,address,status,created_by)
          values (${l}::uuid,${c}::uuid,1,now() + interval '7 days',90,'1 Fixture Way','scheduled',${consultant}::uuid)
        `.execute(trx);
        await sql`
          insert into public.appointments(lead_id,customer_id,cycle,scheduled_at,duration_mins,address,status,created_by)
          values (${l}::uuid,${c}::uuid,2,now() + interval '8 days',90,'1 Fixture Way','scheduled',${consultant}::uuid)
        `.execute(trx);
      })).rejects.toMatchObject({ code: "23505", constraint: "appointments_one_scheduled_per_lead" });
    });
  });

  describe("job-derived lead bands", () => {

    it("covers the sent-quote, manual Collect Deposit, deposit, revert, and no-op note bands", async () => {
      const c = await customer("Band Flow");
      const l = await lead(c);
      const job = await order(c, l);

      let state = await leadState(l);
      expect(state.funnel_stage).toBe("Send Quotation");

      await statusEvent(job.id, "quotation_sent", "fixture quotation sent");
      state = await leadState(l);
      expect(state).toMatchObject({ funnel_stage: "Decision Pending", last_outcome: "Quotation Sent" });

      await sql`update public.leads set funnel_stage='Collect Deposit' where id=${l}::uuid`.execute(db);
      const beforeNote = await sql<{ count: number }>`
        select count(*)::int as count from public.lead_stage_events where lead_id=${l}::uuid and kind='stage'
      `.execute(db);
      await statusEvent(job.id, "quotation_sent", "same-status note");
      const afterNote = await sql<{ count: number }>`
        select count(*)::int as count from public.lead_stage_events where lead_id=${l}::uuid and kind='stage'
      `.execute(db);
      state = await leadState(l);
      expect(afterNote.rows[0]?.count).toBe(beforeNote.rows[0]?.count);
      expect(state.funnel_stage).toBe("Collect Deposit");

      await statusEvent(job.id, "deposit_received", "fixture deposit");
      state = await leadState(l);
      expect(state).toMatchObject({ funnel_stage: "Won", lead_status: "Closed – Won", last_outcome: "Customer Confirmed" });

      await statusEvent(job.id, "quotation_sent", "administrative revert");
      state = await leadState(l);
      expect(state).toMatchObject({ funnel_stage: "Decision Pending", last_outcome: "Quotation Sent" });

      const latest = await sql<{ changed_by: string | null; source: string; counts: boolean }>`
        select changed_by,source,counts_as_appointment_conversion as counts
          from public.lead_stage_events where lead_id=${l}::uuid and kind='stage'
          order by created_at desc,id desc limit 1
      `.execute(db);
      expect(latest.rows[0]).toEqual({ changed_by: consultant, source: "system", counts: true });
    });

    it("gives an order-stage job priority over a declined companion quote in the same cycle", async () => {
      const c = await customer("Mixed Jobs");
      const l = await lead(c);
      const curtain = await order(c, l);
      const mesh = await order(c, l);
      await statusEvent(curtain.id, "quotation_sent", "curtain quote");
      await statusEvent(mesh.id, "quotation_sent", "mesh quote");
      await declineOrder(mesh.id, "quotation_sent", "Product Mismatch", "mesh fixture decline");
      expect((await leadState(l)).funnel_stage).toBe("Decision Pending");
      await statusEvent(curtain.id, "deposit_received", "curtain deposit");
      expect(await leadState(l)).toMatchObject({ funnel_stage: "Won", last_outcome: "Customer Confirmed" });
    });

    it("derives Lost only when every current-cycle quote job is declined, using the latest decline reason", async () => {
      const c = await customer("All Declined");
      const l = await lead(c);
      const first = await order(c, l);
      const second = await order(c, l);
      await statusEvent(first.id, "quotation_sent", "first quote");
      await statusEvent(second.id, "quotation_sent", "second quote");

      await declineOrder(first.id, "quotation_sent", "Competitor", "first fixture decline");
      expect((await leadState(l)).funnel_stage).toBe("Decision Pending");

      await declineOrder(second.id, "quotation_sent", "Price / Budget", "second fixture decline");
      const state = await leadState(l);
      expect(state).toMatchObject({
        funnel_stage: "Lost",
        lead_status: "Closed – Lost",
        closure_reason: "Price / Budget",
        last_outcome: "Customer Declined",
      });
    });

    it("ignores jobs outside the current cycle and is_draft jobs", async () => {
      const c = await customer("Cycle Scope");
      const l = await lead(c, { cycle: 2 });
      const before = await leadState(l);
      const past = await order(c, l, { leadCycle: 1 });
      expect((await leadState(l)).funnel_stage).toBe(before.funnel_stage);

      await order(c, l, { draft: true });
      expect((await leadState(l)).funnel_stage).toBe(before.funnel_stage);

      // Leave the fixture clean for the repair post-checks: moving the job
      // into the current cycle must derive the draft-quote band.
      await sql`update public.orders set lead_cycle=2 where id=${past.id}::uuid`.execute(db);
      expect((await leadState(l)).funnel_stage).toBe("Send Quotation");
    });

    it("E-S1: a draft insert leaves a lead moved on from an all-declined enquiry alone", async () => {
      const c = await customer("Draft Scope");
      const l = await lead(c);
      const job = await order(c, l);
      await statusEvent(job.id, "quotation_sent", "draft-scope quote");
      await declineOrder(job.id, "quotation_sent", "Price / Budget");
      expect((await leadState(l)).funnel_stage).toBe("Lost");
      // An all-declined enquiry does not lock the lead: the consultant moves it on.
      await sql`update public.leads set funnel_stage='Book Appointment',closure_reason=null where id=${l}::uuid`.execute(db);
      const events = await stageEventCount(l);

      await order(c, l, { draft: true });
      expect((await leadState(l)).funnel_stage).toBe("Book Appointment");
      expect(await stageEventCount(l)).toBe(events);
    });

    it("E-S1: a status change on an earlier enquiry's job leaves a manually moved lead alone", async () => {
      const c = await customer("Other Cycle Status");
      const l = await lead(c);
      const earlier = await order(c, l);
      await statusEvent(earlier.id, "quotation_sent", "earlier enquiry quote");
      await statusEvent(earlier.id, "deposit_received", "earlier enquiry deposit");
      expect((await leadState(l)).funnel_stage).toBe("Won");
      // Enquiry 2: one quote, declined; the consultant then moves the lead on.
      await withDerive(false, async () => {
        await sql`update public.leads set cycle=2,funnel_stage='Qualify Lead' where id=${l}::uuid`.execute(db);
      });
      const current = await order(c, l);
      await statusEvent(current.id, "quotation_sent", "current enquiry quote");
      await declineOrder(current.id, "quotation_sent", "Competitor");
      expect((await leadState(l)).funnel_stage).toBe("Lost");
      await sql`update public.leads set funnel_stage='Book Appointment',closure_reason=null where id=${l}::uuid`.execute(db);
      const events = await stageEventCount(l);

      await statusEvent(earlier.id, "po_ready", "earlier enquiry moves on");
      const moved = await sql<{ status: string; cycle: number }>`
        select current_status::text as status,lead_cycle as cycle from public.orders where id=${earlier.id}::uuid
      `.execute(db);
      expect(moved.rows[0]).toEqual({ status: "po_ready", cycle: 1 });
      expect((await leadState(l)).funnel_stage).toBe("Book Appointment");
      expect(await stageEventCount(l)).toBe(events);
    });

    it("guard refuses Lost with a live sent quote, allows derive's in-band writes, and allows manual Won with no job", async () => {
      if (!guardWasPresent) {
        await sql`drop trigger if exists leads_guard_job_stage on public.leads`.execute(db);
        for (const statement of phase18bGuardStatements) await sql.raw(statement).execute(db);
      }
      try {
        const c = await customer("Guarded Quote");
        const l = await lead(c);
        const job = await order(c, l);
        expect((await leadState(l)).funnel_stage).toBe("Send Quotation");
        await statusEvent(job.id, "quotation_sent", "guarded quote sent");
        expect((await leadState(l)).funnel_stage).toBe("Decision Pending");

        await expect((async () => {
          await sql`update public.leads set funnel_stage='Lost',closure_reason='Other' where id=${l}::uuid`.execute(db);
        })()).rejects.toThrow(new RegExp(`lead_stage_owned_by_job[\\s\\S]*${job.display}`));

        const freeCustomer = await customer("Manual Won");
        const freeLead = await lead(freeCustomer);
        await sql`update public.leads set funnel_stage='Won' where id=${freeLead}::uuid`.execute(db);
        expect((await leadState(freeLead)).funnel_stage).toBe("Won");
      } finally {
        if (!guardWasPresent) await sql`drop trigger if exists leads_guard_job_stage on public.leads`.execute(db);
      }
    });
  });

  describe("E-B1: merging enquiries never derives from a stale cycle (derive enabled)", () => {
    preEnforceWindow();
    beforeEach(async () => expect(await deriveEnabled()).toBe(true));

    async function wonLoser(c: string, label: string) {
      const loser = await lead(c);
      const job = await order(c, loser);
      await statusEvent(job.id, "quotation_sent", `${label} quote`);
      await statusEvent(job.id, "deposit_received", `${label} deposit`);
      expect((await leadState(loser)).funnel_stage).toBe("Won");
      return loser;
    }

    it("a job-less open survivor keeps its manual stage when a Won loser with an order folds in", async () => {
      const c = await customer("EB1 Won Loser");
      const loser = await wonLoser(c, "EB1 Won Loser");
      const survivor = await lead(c, { stage: "Book Appointment" });
      const before = await stageEventCount(survivor, "stage") + await stageEventCount(loser, "stage");

      const merged = await mergeInto(survivor, loser);
      expect(merged.survivorCycle).toBe(2);
      expect(await leadState(survivor)).toMatchObject({ funnel_stage: "Book Appointment", cycle: 2 });
      // Only the loser's own history moved over; no derivation wrote a new event.
      expect(await stageEventCount(survivor, "stage")).toBe(before);
    });

    it("a job-less open survivor keeps its manual stage when a Lost loser with a declined quote folds in", async () => {
      const c = await customer("EB1 Lost Loser");
      const loser = await lead(c);
      const job = await order(c, loser);
      await statusEvent(job.id, "quotation_sent", "lost loser quote");
      await declineOrder(job.id, "quotation_sent", "Price / Budget");
      expect((await leadState(loser)).funnel_stage).toBe("Lost");
      const survivor = await lead(c, { stage: "Book Appointment" });

      await mergeInto(survivor, loser);
      expect(await leadState(survivor)).toMatchObject({ funnel_stage: "Book Appointment", closure_reason: null, cycle: 2 });
    });

    it("a survivor with a live sent quote stays Decision Pending when a loser with an order folds in", async () => {
      const c = await customer("EB1 Live Survivor");
      const loser = await wonLoser(c, "EB1 Order Loser");
      const survivor = await lead(c);
      const quote = await order(c, survivor);
      await statusEvent(quote.id, "quotation_sent", "survivor live quote");
      expect((await leadState(survivor)).funnel_stage).toBe("Decision Pending");
      const before = await sql<{ count: number }>`
        select count(*)::int as count from public.lead_stage_events where lead_id=${survivor}::uuid and kind='stage' and to_stage='Won'
      `.execute(db);

      await mergeInto(survivor, loser);
      expect(await leadState(survivor)).toMatchObject({ funnel_stage: "Decision Pending", last_outcome: "Quotation Sent", cycle: 2 });
      const cycles = await sql<{ id: string; lead_cycle: number }>`select id,lead_cycle from public.orders where lead_id=${survivor}::uuid`.execute(db);
      expect(cycles.rows.find((row) => row.id === quote.id)?.lead_cycle).toBe(2);
      const after = await sql<{ count: number }>`
        select count(*)::int as count from public.lead_stage_events where lead_id=${survivor}::uuid and kind='stage' and to_stage='Won'
      `.execute(db);
      expect(after.rows[0]?.count).toBe((before.rows[0]?.count ?? 0) + 1); // only the loser's historical Won event
    });

    it("an open loser's live quote carries in and the survivor moves into the quote's band with exactly one event", async () => {
      const c = await customer("EB1 Open Loser");
      const loser = await lead(c);
      const quote = await order(c, loser);
      await statusEvent(quote.id, "quotation_sent", "open loser quote");
      expect((await leadState(loser)).funnel_stage).toBe("Decision Pending");
      const survivor = await lead(c, { stage: "Book Appointment" });
      const mergeStarted = await dbNow();

      await mergeInto(survivor, loser);
      expect(await leadState(survivor)).toMatchObject({ funnel_stage: "Decision Pending", last_outcome: "Quotation Sent", cycle: 2 });
      const carried = await sql<{ lead_id: string; lead_cycle: number; declined: boolean }>`
        select lead_id,lead_cycle,declined_at is not null as declined from public.orders where id=${quote.id}::uuid
      `.execute(db);
      expect(carried.rows[0]).toEqual({ lead_id: survivor, lead_cycle: 2, declined: false });
      // E-N1: a runtime merge logs a normal system event at merge time (not back-dated, not 'repair').
      const derived = await sql<{ from_stage: string; to_stage: string; source: string; cycle: number; changed_at: Date }>`
        select from_stage,to_stage,source,cycle,changed_at from public.lead_stage_events
         where lead_id=${survivor}::uuid and kind='stage' and created_at >= ${mergeStarted}
      `.execute(db);
      expect(derived.rows).toHaveLength(1);
      expect(derived.rows[0]).toMatchObject({ from_stage: "Book Appointment", to_stage: "Decision Pending", source: "system", cycle: 2 });
      expect(derived.rows[0].changed_at.getTime()).toBeGreaterThanOrEqual(mergeStarted.getTime());
    });

    it("the merged-away lead gains no events", async () => {
      const c = await customer("EB1 No Loser Events");
      const loser = await wonLoser(c, "EB1 Quiet Loser");
      const extra = await order(c, loser);
      await statusEvent(extra.id, "quotation_sent", "second loser quote");
      const survivor = await lead(c, { stage: "Book Appointment" });
      const mergeStarted = await dbNow();

      await mergeInto(survivor, loser);
      expect(await leadState(loser)).toMatchObject({ merged_into_lead_id: survivor, is_archived: true });
      expect(await stageEventCount(loser)).toBe(0);
      const newOnSurvivor = await sql<{ kind: string }>`
        select kind from public.lead_stage_events where lead_id=${survivor}::uuid and created_at >= ${mergeStarted}
      `.execute(db);
      expect(newOnSurvivor.rows.map((row) => row.kind)).toEqual(["merged"]);
    });
  });

  it("UI-B1: the Quotes tab, lead jobs and current quotes share one sent date / valid-until source", async () => {
    const c = await customer("Quote Facts");
    const l = await lead(c);
    const job = await order(c, l, { price: 318000 });
    await statusEvent(job.id, "quotation_sent", "sent before the quotation recorded it");
    // The quotation row exists but never recorded sent_at (local draft revision).
    await sql`
      insert into public.order_quotations(
        id,order_id,revision,crm_quote_key,status,issue_date,expiry_date,lines,quoted_total_cents,customer_message,created_by,updated_by
      ) values (
        ${randomUUID()}::uuid,${job.id}::uuid,1,${`quote-facts-${RUN}`},'local_draft',current_date - 3,current_date + 20,
        ${JSON.stringify([{ description: "Synthetic package", quantity: 1, unit_price_cents: 318000, total_cents: 318000 }])}::jsonb,
        318000,'Synthetic quotation',${admin}::uuid,${admin}::uuid
      )
    `.execute(db);
    const event = await sql<{ created_at: Date; expiry: string }>`
      select e.created_at,(current_date + 20)::text as expiry from public.order_status_events e
       where e.order_id=${job.id}::uuid and e.status='quotation_sent' order by e.created_at asc limit 1
    `.execute(db);
    const sentAt = event.rows[0].created_at;
    const expiry = event.rows[0].expiry;
    const today = todayInSingapore();

    const facts = (await loadJobQuoteFacts(db, [job.id])).get(job.id);
    expect(facts).toEqual({ sentAt, expiryDate: expiry, totalCents: 318000 });
    const tab = quoteDateFacts("quotation_sent", facts, 7, today);
    expect(tab).toEqual({ sentAt, sentOn: toSgDate(sentAt), validUntil: expiry, expired: false });

    const leadJob = (await loadLeadJobs(db, l, 7)).find((row) => row.id === job.id);
    expect(leadJob).toMatchObject({ sentAt: tab.sentOn, validUntil: tab.validUntil });
    const current = (await loadCurrentQuotesByLead(db, [l], 7)).get(l)?.find((row) => row.id === job.id);
    expect(current).toMatchObject({ status: "sent", sentAt: tab.sentOn, validUntil: tab.validUntil, totalCents: 318000 });
  });

  describe("E-S7: confirm_order_invoice_deposit roles (rolled back)", () => {
    const ROLLBACK = new Error("e-s7 rollback");

    it("refuses consultant and ops at quotation_sent, accepts admin, refuses a declined quote, and lets ops verify an already-received deposit", async () => {
      await expect(db.transaction().execute(async (trx) => {
        const c = randomUUID();
        await sql`insert into public.customers(id,name,created_by) values (${c}::uuid,${`Deposit Roles ${RUN}`},${admin}::uuid)`.execute(trx);
        const insertJob = async (status: string, declined: boolean) => {
          const id = randomUUID();
          await sql`
            insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,current_status,price_quoted_cents,deposit_cents,development,site_address)
            values (${id}::uuid,'',2097,${seq++},${c}::uuid,${consultant}::uuid,${status},240000,120000,'Fixture Estate','1 Fixture Way')
          `.execute(trx);
          if (declined) {
            await sql`update public.orders set declined_at=now(),declined_by=${admin}::uuid,declined_reason='Competitor',declined_note='e-s7' where id=${id}::uuid`.execute(trx);
          }
          await sql`
            insert into public.order_invoice_ledger(order_id,organization_id,invoice_id,payment_id,invoice_state,payment_state,verified_fingerprint,document)
            values (${id}::uuid,'e-s7-org',${`INV-${id}`},${`PAY-${id}`},'linked','linked','fp-e-s7',${JSON.stringify({ totalCents: 240000 })}::jsonb)
          `.execute(trx);
          return id;
        };
        const confirm = (orderId: string, actor: string) => sql`
          select public.confirm_order_invoice_deposit(${orderId}::uuid,${`INV-${orderId}`},${`PAY-${orderId}`},240000,120000,'fp-e-s7',${actor}::uuid)
        `.execute(trx);
        const refused = async (orderId: string, actor: string, message: RegExp) => {
          await sql`savepoint e_s7`.execute(trx);
          await expect(confirm(orderId, actor)).rejects.toThrow(message);
          await sql`rollback to savepoint e_s7`.execute(trx);
        };
        const status = async (orderId: string) => (await sql<{ status: string }>`
          select current_status::text as status from public.orders where id=${orderId}::uuid
        `.execute(trx)).rows[0]?.status;

        const sent = await insertJob("quotation_sent", false);
        await refused(sent, consultant, /admin access required/);
        await refused(sent, ops, /admin access required/);
        expect(await status(sent)).toBe("quotation_sent");
        await confirm(sent, admin);
        expect(await status(sent)).toBe("deposit_received");

        const declined = await insertJob("quotation_sent", true);
        await refused(declined, admin, /declined quote cannot confirm deposit/);
        expect(await status(declined)).toBe("quotation_sent");

        const received = await insertJob("deposit_received", false);
        const events = async () => (await sql<{ count: number }>`
          select count(*)::int as count from public.order_status_events where order_id=${received}::uuid
        `.execute(trx)).rows[0]?.count;
        const before = await events();
        await confirm(received, ops);
        expect(await status(received)).toBe("deposit_received");
        expect(await events()).toBe(before);
        await refused(received, consultant, /operations access required/);
        throw ROLLBACK;
      })).rejects.toBe(ROLLBACK);
    });
  });

  it("refresh counts only current-cycle interactions and the matching baseline", async () => {
    const c = await customer("Cycle Refresh");
    const l = await lead(c, { cycle: 2 });
    await sql`
      insert into public.lead_import_baselines(lead_id,as_of,unanswered_followups,last_contact_at,last_customer_response_at,last_message_by,cycle)
      values (${l}::uuid,timestamptz '2026-01-01 00:00:00+00',5,timestamptz '2026-01-02 00:00:00+00',timestamptz '2026-01-03 00:00:00+00','Inbound',1)
    `.execute(db);
    await sql`
      insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type,channel,cycle)
      values
        (${l}::uuid,timestamptz '2026-01-04 00:00:00+00','Inbound','Customer Message','WhatsApp',1),
        (${l}::uuid,timestamptz '2026-02-01 00:00:00+00','Outbound','Follow-Up','WhatsApp',2),
        (${l}::uuid,timestamptz '2026-02-02 00:00:00+00','Outbound','Follow-Up','WhatsApp',2)
    `.execute(db);
    await sql`select public.refresh_lead_interaction_state(${l}::uuid)`.execute(db);
    let row = await sql<{ unanswered: number; responseAt: Date | null; by: string | null }>`
      select unanswered_followups as unanswered,last_customer_response_at as "responseAt",last_message_by as by
        from public.leads where id=${l}::uuid
    `.execute(db);
    expect(row.rows[0]).toMatchObject({ unanswered: 2, responseAt: null, by: "Outbound" });

    await sql`
      insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type,channel,cycle)
      values (${l}::uuid,timestamptz '2026-02-03 00:00:00+00','Inbound','Customer Message','WhatsApp',2)
    `.execute(db);
    await sql`select public.refresh_lead_interaction_state(${l}::uuid)`.execute(db);
    row = await sql<{ unanswered: number; responseAt: Date | null; by: string | null }>`
      select unanswered_followups as unanswered,last_customer_response_at as "responseAt",last_message_by as by
        from public.leads where id=${l}::uuid
    `.execute(db);
    expect(row.rows[0]?.unanswered).toBe(0);
    expect(row.rows[0]?.responseAt?.toISOString()).toBe("2026-02-03T00:00:00.000Z");
    expect(row.rows[0]?.by).toBe("Inbound");
  });

  describe("repair steps 3/4/5 (step 7 retired)", () => {
    preEnforceWindow();
    const reportDir = path.join(os.tmpdir(), `phase18b-repair-test-${RUN}`);
    const fixture: Record<string, string> = {};

    // Production runs these repairs BEFORE enabling derive, so the fixtures
    // and steps run with it off; afterAll switches it back on even when a
    // test fails (E-S8).
    afterAll(async () => setDeriveEnabled(true));

    beforeAll(async () => {
      await setDeriveEnabled(false);
      await fs.mkdir(reportDir, { recursive: true });

      // Step 3: survivor is the open lead; loser is already on cycle two and
      // has rows in both cycles so renumbering is observable after the merge.
      fixture.mergeCustomer = await customer("Merge");
      fixture.mergeSurvivor = await lead(fixture.mergeCustomer, { stage: "Send Quotation" });
      fixture.mergeLoser = await lead(fixture.mergeCustomer, { stage: "Lost", closure: "Other", cycle: 2 });
      fixture.mergePastJob = (await order(fixture.mergeCustomer, fixture.mergeLoser, { leadCycle: 1 })).id;
      fixture.mergeCurrentJob = (await order(fixture.mergeCustomer, fixture.mergeLoser)).id;
      await sql`
        insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type,cycle)
        values (${fixture.mergeLoser}::uuid,now(),'Outbound','Note',1)
      `.execute(db);
      await sql`
        insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type)
        values (${fixture.mergeLoser}::uuid,now(),'Outbound','Note')
      `.execute(db);
      await sql`
        insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type)
        values (${fixture.mergeSurvivor}::uuid,now(),'Outbound','Note')
      `.execute(db);

      // Step 4/new lead: gaps Jan 1 → Jan 20 stay together; Jan 20 → Mar 1
      // opens a second cycle. The two past live quotes default to declined.
      fixture.newCustomer = await customer("Leadless Grouped");
      fixture.newOldA = (await order(fixture.newCustomer, null, { createdAt: new Date("2026-01-01T00:00:00Z") })).id;
      fixture.newOldB = (await order(fixture.newCustomer, null, { createdAt: new Date("2026-01-20T00:00:00Z") })).id;
      fixture.newCurrent = (await order(fixture.newCustomer, null, { createdAt: new Date("2026-03-01T00:00:00Z") })).id;

      // Step 4/existing lead: the leadless January job files into cycle one;
      // the existing lead and its current-cycle rows are renumbered upward.
      fixture.renumberCustomer = await customer("Renumber");
      fixture.renumberLead = await lead(fixture.renumberCustomer, { stage: "Decision Pending" });
      fixture.renumberOldJob = (await order(fixture.renumberCustomer, null, { createdAt: new Date("2026-01-01T00:00:00Z") })).id;
      fixture.renumberCurrentJob = (await order(fixture.renumberCustomer, fixture.renumberLead, { createdAt: new Date("2026-03-10T00:00:00Z") })).id;
      await sql`
        insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type)
        values (${fixture.renumberLead}::uuid,timestamptz '2026-03-09 00:00:00+00','Outbound','Note')
      `.execute(db);

      // Step 5: a closed lead with a live quote, and an out-of-band lead whose
      // newer interaction outcome must survive derivation.
      fixture.closedCustomer = await customer("Closed Live Quote");
      fixture.closedLead = await lead(fixture.closedCustomer, { stage: "Lost", closure: "Competitor" });
      fixture.closedJob = (await order(fixture.closedCustomer, fixture.closedLead)).id;
      await statusEvent(fixture.closedJob, "quotation_sent", "closed-lead fixture quote");

      fixture.outcomeCustomer = await customer("Newer Outcome");
      fixture.outcomeLead = await lead(fixture.outcomeCustomer, { stage: "Qualify Lead", outcome: "Customer Replied" });
      fixture.outcomeJob = (await order(fixture.outcomeCustomer, fixture.outcomeLead)).id;
      await statusEvent(fixture.outcomeJob, "quotation_sent", "outcome fixture quote");
      await sql`
        insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type,channel)
        values (${fixture.outcomeLead}::uuid,now() + interval '2 hours','Inbound','Customer Message','WhatsApp')
      `.execute(db);
    }, 120_000);

    it("step 3 merges duplicate leads into cycle-preserving history with merged audit events", async () => {
      const out = settle("3", reportDir);
      expect(out).toContain("Committed.");

      const survivor = await leadState(fixture.mergeSurvivor);
      const loser = await leadState(fixture.mergeLoser);
      expect(survivor.cycle).toBe(3);
      expect(loser).toMatchObject({ merged_into_lead_id: fixture.mergeSurvivor, is_archived: true });

      const jobs = await sql<{ id: string; lead_id: string | null; lead_cycle: number | null; declined: boolean }>`
        select id,lead_id,lead_cycle,declined_at is not null as declined
          from public.orders where id in (${fixture.mergePastJob}::uuid,${fixture.mergeCurrentJob}::uuid) order by lead_cycle
      `.execute(db);
      expect(jobs.rows).toEqual([
        { id: fixture.mergePastJob, lead_id: fixture.mergeSurvivor, lead_cycle: 1, declined: true },
        { id: fixture.mergeCurrentJob, lead_id: fixture.mergeSurvivor, lead_cycle: 2, declined: true },
      ]);

      const interactions = await sql<{ count: number; cycles: string }>`
        select count(*)::int as count,string_agg(cycle::text, ',' order by cycle) as cycles
          from public.lead_interactions where lead_id=${fixture.mergeSurvivor}::uuid
      `.execute(db);
      expect(interactions.rows[0]?.count).toBe(3);
      expect(interactions.rows[0]?.cycles).toBe("1,2,3");
      const events = await sql<{ count: number; repairRows: number }>`
        select count(*)::int as count,
          count(*) filter (where source='repair' and counts_as_appointment_conversion=false)::int as "repairRows"
          from public.lead_stage_events
         where lead_id in (${fixture.mergeSurvivor}::uuid,${fixture.mergeLoser}::uuid) and kind='merged'
      `.execute(db);
      expect(events.rows[0]).toEqual({ count: 1, repairRows: 1 });

      // The shared local cluster can hold unrelated manual groups (e.g. the
      // two-scheduled-appointment fixtures), so assert on this suite's own
      // groups: nothing left to merge, and none of this run's leads reported.
      const dryAgain = repair(["--step", "3"], reportDir);
      expect(dryAgain).toMatch(/Dry run: 0 merge groups \(\d+ manual\)/);
      const reportFile = /Report: (\S+?\.md)/.exec(dryAgain)?.[1];
      expect(reportFile).toBeTruthy();
      expect(await fs.readFile(reportFile!, "utf8")).not.toContain(RUN);
    }, 180_000);

    it("step 4 groups lead-less jobs by 30 days, creates/fills cycles, declines past live quotes, and renumbers existing leads", async () => {
      repair(["--step", "4"], reportDir);
      const rehearsal = repair(["--step", "4", "--rehearse"], reportDir);
      expect(rehearsal).toContain("Rehearsal complete; rolling back");

      // Cycle numbers are derived context, not row identity. Renumber this
      // fixture after the report is written: the execute must still apply the
      // report's decided rows in one pass instead of skipping them as stale.
      const cycleShift = 4;
      for (const table of ["lead_stage_events", "lead_interactions", "appointments", "appointment_events", "lead_import_baselines"] as const) {
        await sql`
          update ${sql.table(`public.${table}`)}
             set cycle = cycle + ${cycleShift}
           where lead_id = ${fixture.renumberLead}::uuid
             and cycle is not null
        `.execute(db);
      }
      await sql`
        update public.orders
           set lead_cycle = lead_cycle + ${cycleShift}
         where lead_id = ${fixture.renumberLead}::uuid
           and lead_cycle is not null
      `.execute(db);
      await sql`
        update public.leads
           set cycle = cycle + ${cycleShift}
         where id = ${fixture.renumberLead}::uuid
      `.execute(db);

      const out = repair(["--step", "4", "--execute", "--yes"], reportDir);
      expect(out).toContain("Committed.");

      const newJobs = await sql<{ id: string; lead_id: string | null; lead_cycle: number | null; declined: boolean }>`
        select id,lead_id,lead_cycle,declined_at is not null as declined
          from public.orders where id in (${fixture.newOldA}::uuid,${fixture.newOldB}::uuid,${fixture.newCurrent}::uuid)
          order by created_at
      `.execute(db);
      expect(newJobs.rows).toHaveLength(3);
      const createdLead = newJobs.rows[0]?.lead_id;
      expect(createdLead).toBeTruthy();
      expect(newJobs.rows.map((row) => [row.lead_cycle, row.declined])).toEqual([[1, true], [1, true], [2, false]]);
      expect(newJobs.rows.every((row) => row.lead_id === createdLead)).toBe(true);
      const created = await leadState(createdLead!);
      expect(created).toMatchObject({ cycle: 2, funnel_stage: "Send Quotation" });

      const renumbered = await leadState(fixture.renumberLead);
      expect(renumbered.cycle).toBe(6);
      const renumberJobs = await sql<{ id: string; lead_cycle: number | null; declined: boolean }>`
        select id,lead_cycle,declined_at is not null as declined
          from public.orders where id in (${fixture.renumberOldJob}::uuid,${fixture.renumberCurrentJob}::uuid)
      `.execute(db);
      expect(Object.fromEntries(renumberJobs.rows.map((row) => [row.id, row.lead_cycle]))).toEqual({
        [fixture.renumberOldJob]: 5,
        [fixture.renumberCurrentJob]: 6,
      });
      expect(renumberJobs.rows.find((row) => row.id === fixture.renumberOldJob)?.declined).toBe(true);
      const interactionCycle = await sql<{ cycle: number | null }>`
        select cycle from public.lead_interactions where lead_id=${fixture.renumberLead}::uuid
      `.execute(db);
      expect(interactionCycle.rows[0]?.cycle).toBe(6);

      const dryAgain = repair(["--step", "4"], reportDir);
      expect(dryAgain).toContain("Dry run: 0 quotes/orders without a lead across 0 customers; 0 new leads, 0 decline/carry decisions");
    }, 180_000);

    it("E-B1: step 4 re-run with derive enabled leaves a job-less open lead's stage alone", async () => {
      await withDerive(true, async () => {
        const c = await customer("Step4 Rerun");
        const l = await lead(c, { stage: "Book Appointment" });
        const stale = await order(c, null, { createdAt: new Date("2026-01-05T00:00:00Z") });
        await statusEvent(stale.id, "quotation_sent", "stale lead-less quote");
        const events = await stageEventCount(l);

        const dry = repair(["--step", "4"], reportDir);
        expect(dry).toMatch(/1 decline\/carry decisions/);
        const report = await fs.readFile(/Report: (\S+?\.md)/.exec(dry)?.[1] ?? "", "utf8");
        expect(report).toContain(`auto:decline`);
        expect(report).toContain(stale.display);
        const out = repair(["--step", "4", "--execute", "--yes"], reportDir);
        expect(out).toContain("Committed.");

        expect(await leadState(l)).toMatchObject({ funnel_stage: "Book Appointment", cycle: 2 });
        expect(await stageEventCount(l)).toBe(events);
        const job = await sql<{ lead_id: string; lead_cycle: number; declined: boolean }>`
          select lead_id,lead_cycle,declined_at is not null as declined from public.orders where id=${stale.id}::uuid
        `.execute(db);
        expect(job.rows[0]).toEqual({ lead_id: l, lead_cycle: 1, declined: true });
        expect(repair(["--step", "4"], reportDir)).toContain("Dry run: 0 quotes/orders without a lead");
      });
    }, 180_000);

    it("step 5 declines live quotes on closed leads, derives bands, preserves newer outcomes, and is idempotent", async () => {
      const dry = repair(["--step", "5"], reportDir);
      const report = await fs.readFile(/Report: (\S+?\.md)/.exec(dry)?.[1] ?? "", "utf8");
      const closedRow = report.split("\n").find((line) => line.includes(`S5-${fixture.closedLead}`)) ?? "";
      expect(closedRow).toContain("| auto:apply |");
      expect(closedRow).toMatch(/Lost \(Competitor\), closed on an unrecorded date/);
      expect(closedRow).toMatch(/sent \d{4}-\d{2}-\d{2}, S\$2,400, consultant Cycles consultant/);
      expect(closedRow).toMatch(/\*\*apply — quote \S+ is declined; the lead stays Lost\*\* \/ reactivate/);
      const outcomeRow = report.split("\n").find((line) => line.includes(`S5-${fixture.outcomeLead}`)) ?? "";
      expect(outcomeRow).toMatch(/Qualify Lead → Decision Pending because its current enquiry has sent quote/);
      expect(dry).toMatch(/Outside its band \(not a closed lead with a live quote\): JCT-/);

      const out = settle("5", reportDir);
      expect(out).toContain("Committed.");

      const closedJob = await sql<{ declined: boolean; reason: string | null }>`
        select declined_at is not null as declined,declined_reason as reason from public.orders where id=${fixture.closedJob}::uuid
      `.execute(db);
      expect(closedJob.rows[0]).toEqual({ declined: true, reason: "Competitor" });
      // The lead was already Lost: after the decline it is inside the
      // all-declined band, so derivation correctly writes nothing at all.
      expect(await leadState(fixture.closedLead)).toMatchObject({ funnel_stage: "Lost", last_outcome: null });

      const outcome = await leadState(fixture.outcomeLead);
      expect(outcome).toMatchObject({ funnel_stage: "Decision Pending", last_outcome: "Customer Replied" });
      const repairEvent = await sql<{ from_stage: string; to_stage: string; source: string; counts: boolean; changed_at: Date }>`
        select from_stage,to_stage,source,counts_as_appointment_conversion as counts,changed_at
          from public.lead_stage_events
         where lead_id=${fixture.outcomeLead}::uuid and kind='stage' and source='repair'
         order by created_at desc,id desc limit 1
      `.execute(db);
      expect(repairEvent.rows[0]).toMatchObject({
        from_stage: "Decision Pending",
        to_stage: "Decision Pending",
        source: "repair",
        counts: false,
      });
      const drivingEvent = await sql<{ created_at: Date }>`
        select created_at from public.order_status_events where order_id=${fixture.outcomeJob}::uuid
        order by created_at desc,id desc limit 1
      `.execute(db);
      expect(repairEvent.rows[0]?.changed_at.getTime()).toBe(drivingEvent.rows[0]?.created_at.getTime());

      const dryAgain = repair(["--step", "5"], reportDir);
      expect(dryAgain).toContain("Dry run: 0 rows (0 closed leads with a live quote, 0 other leads outside their band)");
      const second = repair(["--step", "5", "--execute", "--yes"], reportDir);
      expect(second).toContain('"applied": 0');
      expect(second).toContain('"declinedJobs": 0');
    }, 180_000);

    it("PM-B2: step 5 reactivate keeps a quote newer than the closure live and brings the lead back, due today", async () => {
      const c = await customer("Reactivate");
      const l = await lead(c, { stage: "Lost", closure: "Ghosted" });
      await sql`
        insert into public.lead_stage_events(lead_id,from_stage,to_stage,changed_at,source,kind)
        values (${l}::uuid,'Decision Pending','Lost',now() - interval '3 days','user','stage')
      `.execute(db);
      const job = await order(c, l, { createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) });
      await statusEvent(job.id, "quotation_sent", "quote revised after the lead was closed");

      const dry = repair(["--step", "5"], reportDir);
      const report = await fs.readFile(/Report: (\S+?\.md)/.exec(dry)?.[1] ?? "", "utf8");
      const row = report.split("\n").find((line) => line.includes(`S5-${l}`)) ?? "";
      expect(row).toContain("| auto:reactivate |");
      expect(row).toContain("quote newer than closure");
      expect(row).toMatch(/Lost \(Ghosted\), closed \d{4}-\d{2}-\d{2}/);
      expect(row).toMatch(/\*\*reactivate — the quote stays live; the lead moves Lost → Decision Pending, due today\*\*/);
      const out = repair(["--step", "5", "--execute", "--yes"], reportDir);
      expect(out).toContain("Committed.");
      expect(out).toContain('"reactivated": 1');

      const state = await sql<{ funnel_stage: string; lead_status: string; due: string | null }>`
        select funnel_stage,lead_status,next_action_date::text as due from public.leads where id=${l}::uuid
      `.execute(db);
      expect(state.rows[0]).toEqual({ funnel_stage: "Decision Pending", lead_status: "Active", due: todayInSingapore() });
      const live = await sql<{ declined: boolean }>`select declined_at is not null as declined from public.orders where id=${job.id}::uuid`.execute(db);
      expect(live.rows[0]?.declined).toBe(false);
      expect(repair(["--step", "5"], reportDir)).toContain("Dry run: 0 rows");
    }, 180_000);

    // Phase 18D retired step 7 (lead quote fields → lead_legacy_quotes):
    // production executed it, and the lead columns it read are dropped. Quote
    // facts now come from order_quotations and lead_legacy_quotes only.
    it("step 7 was retired in Phase 18D: every mode exits non-zero before connecting, so nothing is written", async () => {
      const refusal = (args: string[]) => {
        try {
          repair(args, reportDir);
        } catch (error) {
          return error as { status?: number; stderr?: string };
        }
        throw new Error(`expected ${args.join(" ")} to be refused`);
      };
      const legacyQuotes = async () => (await sql<{ count: number }>`
        select count(*)::int as count from public.lead_legacy_quotes
      `.execute(db)).rows[0]?.count;
      const before = await legacyQuotes();
      for (const mode of [[], ["--rehearse"], ["--execute", "--yes"]]) {
        const failure = refusal(["--step", "7", ...mode]);
        expect(failure.status).not.toBe(0);
        expect(String(failure.stderr)).toContain("Step 7 was retired in Phase 18D");
      }
      // Refused before any connection: an unreachable local database gives the
      // same refusal, never a connection error.
      const unreachable = refusal(["--step", "7", "--execute", "--yes", "--db-url", "postgresql://127.0.0.1:1/drapeworks_priority_local"]);
      expect(unreachable.status).not.toBe(0);
      expect(String(unreachable.stderr)).toContain("Step 7 was retired in Phase 18D");
      await expect(fs.access(path.join(reportDir, "step-7-report.md"))).rejects.toThrow();
      expect(await legacyQuotes()).toBe(before);
    }, 180_000);
  });

  describe("Run 3: entry routing, idempotency, Reopen and merge into enquiries", () => {
    beforeEach(async () => expect(await deriveEnabled()).toBe(true));
    afterEach(() => {
      session.current = null;
    });

    const route = (input: Partial<JobLeadInput> & { customerId: string }) => db.transaction().execute((trx) => resolveJobLead(trx, {
      leadId: null, userId: consultant, customerName: "Synthetic", mobile: null, productLine: "curtain", isDraft: false, ...input,
    }));
    const refusal = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof EntryRefusalError) return error.offer;
        throw error;
      }
      throw new Error("expected an entry refusal");
    };

    it("gives a genuinely new walk-in a lead at Send Quotation, owned by and assigned to the creator, due today", async () => {
      const c = await customer("Walk In");
      const leadId = await route({ customerId: c, leadSource: "Referral" });
      const row = await sql<{ funnel_stage: string; owner_id: string; assigned_consultant_id: string; source: string; due: string; customer_id: string; cycle: number }>`
        select funnel_stage,owner_id,assigned_consultant_id,source,next_action_date::text as due,customer_id,cycle
          from public.leads where id=${leadId}::uuid
      `.execute(db);
      expect(row.rows[0]).toEqual({
        funnel_stage: "Send Quotation", owner_id: consultant, assigned_consultant_id: consultant, source: "Referral",
        due: todayInSingapore(), customer_id: c, cycle: 1,
      });
    });

    it("joins an existing customer's open lead; Lost / Not Qualified must Reopen first", async () => {
      const open = await customer("Entry Open");
      const openLead = await lead(open, { stage: "Decision Pending" });
      expect(await route({ customerId: open })).toBe(openLead);

      for (const stage of ["Lost", "Not Qualified"]) {
        const closed = await customer(`Entry ${stage}`);
        const closedLead = await lead(closed, { stage, closure: "Competitor" });
        expect(await refusal(route({ customerId: closed }))).toMatchObject({ kind: "reopen", leadId: closedLead, stage });
      }
    });

    it("takes a job on a Won enquiry only through Add when it holds an order; a manually-Won one must Reopen", async () => {
      const c = await customer("Entry Won");
      const l = await lead(c);
      const job = await order(c, l);
      await statusEvent(job.id, "quotation_sent", "won fixture quote");
      await statusEvent(job.id, "deposit_received", "won fixture deposit");
      expect((await leadState(l)).funnel_stage).toBe("Won");
      expect(await refusal(route({ customerId: c }))).toMatchObject({ kind: "choose", leadId: l, orderDisplayId: job.display, defaultChoice: "add" });
      expect(await route({ customerId: c, enquiryChoice: "add", productLine: "mesh" })).toBe(l);
      // The order is a live curtain job of the enquiry, so a second curtain job still asks first.
      expect(await refusal(route({ customerId: c, enquiryChoice: "add" }))).toMatchObject({ kind: "same-line", displayIds: [job.display] });
      expect(await route({ customerId: c, enquiryChoice: "add", confirmSameLine: true })).toBe(l);

      const manual = await customer("Entry Manual Won");
      const manualLead = await lead(manual, { stage: "Won" });
      expect(await refusal(route({ customerId: manual, enquiryChoice: "add" }))).toMatchObject({ kind: "reopen", leadId: manualLead, stage: "Won" });
    });

    it("asks before a second live same-line quote, never for mesh alongside curtain or for a draft", async () => {
      const c = await customer("Entry Same Line");
      const l = await lead(c);
      const first = await order(c, l);
      expect(await refusal(route({ customerId: c }))).toMatchObject({ kind: "same-line", productLine: "curtain", displayIds: [first.display] });
      expect(await route({ customerId: c, confirmSameLine: true })).toBe(l);
      expect(await route({ customerId: c, productLine: "mesh" })).toBe(l);
      expect(await route({ customerId: c, isDraft: true })).toBe(l);
    });

    it("E-S2: submitting a draft restamps it into the current enquiry, or refuses (Reopen / same line) with nothing written", async () => {
      const submit = (orderId: string, leadId: string, extra: Partial<JobLeadInput> = {}) => db.transaction().execute(async (trx) => {
        const lead = await finaliseDraftJobLead(trx, orderId, {
          customerId: extra.customerId ?? "", leadId, userId: consultant, customerName: "Synthetic", mobile: null, productLine: "curtain", ...extra,
        });
        await trx.updateTable("orders").set({ is_draft: false }).where("id", "=", orderId).execute();
        return lead;
      });
      const job = async (id: string) => (await sql<{ lead_cycle: number | null; is_draft: boolean }>`
        select lead_cycle,is_draft from public.orders where id=${id}::uuid
      `.execute(db)).rows[0];

      // A draft saved during enquiry 1 of a lead now on enquiry 2 joins enquiry 2.
      const c = await customer("Draft Submit");
      const l = await lead(c, { stage: "Book Appointment", cycle: 2 });
      const draft = await order(c, l, { draft: true, leadCycle: 1, status: "quotation_sent" });
      expect(await submit(draft.id, l, { customerId: c })).toBe(l);
      expect(await job(draft.id)).toEqual({ lead_cycle: 2, is_draft: false });
      expect((await leadState(l)).funnel_stage).toBe("Decision Pending");

      // The lead closed while the draft waited: Reopen, and the draft stays a draft.
      const closed = await customer("Draft Submit Lost");
      const closedLead = await lead(closed, { stage: "Lost", closure: "Competitor" });
      const stale = await order(closed, closedLead, { draft: true, status: "quotation_sent" });
      expect(await refusal(submit(stale.id, closedLead, { customerId: closed }))).toMatchObject({ kind: "reopen", leadId: closedLead });
      expect(await job(stale.id)).toEqual({ lead_cycle: 1, is_draft: true });

      // A live curtain quote already in the enquiry: confirm before a second one.
      const same = await customer("Draft Submit Same");
      const sameLead = await lead(same, { stage: "Decision Pending" });
      const live = await order(same, sameLead, { status: "quotation_sent" });
      const second = await order(same, sameLead, { draft: true, status: "quotation_sent" });
      expect(await refusal(submit(second.id, sameLead, { customerId: same }))).toMatchObject({ kind: "same-line", displayIds: [live.display] });
      expect(await job(second.id)).toEqual({ lead_cycle: 1, is_draft: true });
      expect(await submit(second.id, sameLead, { customerId: same, confirmSameLine: true })).toBe(sameLead);
      expect(await job(second.id)).toEqual({ lead_cycle: 1, is_draft: false });
    });

    it("finds the first job of a repeated submission key, and the index refuses a second job with it", async () => {
      const c = await customer("Idempotent");
      const l = await lead(c);
      const key = randomUUID();
      const first = await order(c, l);
      await sql`update public.orders set submission_key=${key}::uuid where id=${first.id}::uuid`.execute(db);
      expect(await findSubmittedJob(db, key)).toBe(first.id);
      expect(await findSubmittedJob(db, undefined)).toBeNull();
      const second = await order(c, l);
      let conflict: unknown = null;
      try {
        await sql`update public.orders set submission_key=${key}::uuid where id=${second.id}::uuid`.execute(db);
      } catch (error) {
        conflict = error;
      }
      expect(isSubmissionKeyConflict(conflict)).toBe(true);
    });

    it("Reopen starts the next enquiry, carries one quote, declines another in the closed enquiry", async () => {
      const c = await customer("Reopen");
      const l = await lead(c, { stage: "Lost", closure: "Competitor" });
      const { carried, dropped } = await withDerive(false, async () => ({
        carried: await order(c, l, { status: "quotation_sent" }),
        dropped: await order(c, l, { status: "quotation_sent", createdAt: new Date(Date.now() - 60_000) }),
      }));
      const before = await sql<{ updated_at: Date; source: string | null }>`select updated_at,source from public.leads where id=${l}::uuid`.execute(db);
      const priorSource = before.rows[0].source ?? "not recorded";

      session.current = { user: { id: consultant }, profile: { role: "ops" } };
      await expect(reopenLead({ lead_id: l })).rejects.toThrow("Forbidden");

      session.current = { user: { id: admin }, profile: { role: "admin" } };
      const result = await reopenLead({
        lead_id: l, expected_updated_at: before.rows[0].updated_at.toISOString(), source: "Referral", owner_id: consultant,
        note: "Synthetic reopen", bring_back: [],
        live_quotes: [{ order_id: carried.id, choice: "carry" }, { order_id: dropped.id, choice: "decline", reason: "Competitor" }],
      });
      expect(result).toEqual({ ok: true, consequence: `Moves to Decision Pending — follows ${carried.display}.` });

      const state = await leadState(l);
      expect(state).toMatchObject({ cycle: 2, funnel_stage: "Decision Pending", closure_reason: null });
      const jobs = await sql<{ id: string; lead_cycle: number; declined_reason: string | null }>`
        select id,lead_cycle,declined_reason from public.orders where lead_id=${l}::uuid order by created_at
      `.execute(db);
      expect(jobs.rows).toEqual([
        { id: dropped.id, lead_cycle: 1, declined_reason: "Competitor" },
        { id: carried.id, lead_cycle: 2, declined_reason: null },
      ]);
      const marker = await sql<{ cycle: number; from_stage: string; note: string }>`
        select cycle,from_stage,note from public.lead_stage_events where lead_id=${l}::uuid and kind='reopened'
      `.execute(db);
      // PM 3: the note keeps what Reopen overwrote — closure reason, source, owner.
      expect(marker.rows).toEqual([{
        cycle: 2, from_stage: "Lost",
        note: `Source: Referral. Synthetic reopen. Previous enquiry: final stage Lost (Competitor), source ${priorSource}, owner Cycles consultant ${RUN}.`,
      }]);
    });

    it("merging two customers with live leads keeps one lead and folds the other in as an earlier enquiry", async () => {
      const a = await customer("Merge Keep");
      const b = await customer("Merge Fold");
      const keep = await lead(a);
      const fold = await lead(b, { stage: "Lost", closure: "Competitor" });
      const merged = await db.transaction().execute(async (trx) => {
        const plan = await planMerge(trx, a, b);
        expect(plan.refusal).toBeNull();
        expect(plan.defaultSurvivorLeadId).toBe(keep);
        expect(plan.enquiries.map((enquiry) => enquiry.leadId).sort()).toEqual([keep, fold].sort());
        expect(linkAllowed(plan)).toBe(true);
        return executeMerge(trx, plan, admin, "admin");
      });
      expect(merged.survivorLeadId).toBe(keep);
      // Spec 21b: with one open lead, picking the closed one as survivor is refused.
      const c = await customer("Merge Lock Keep");
      const d = await customer("Merge Lock Fold");
      const open = await lead(c);
      const closed = await lead(d, { stage: "Lost", closure: "Competitor" });
      await expect(db.transaction().execute(async (trx) => {
        const plan = await planMerge(trx, c, d);
        return executeMerge(trx, plan, admin, "admin", { survivorLeadId: closed });
      })).rejects.toThrow("The open enquiry continues");
      expect((await leadState(closed)).merged_into_lead_id).toBeNull();
      expect((await leadState(open)).merged_into_lead_id).toBeNull();
      expect((await leadState(fold)).merged_into_lead_id).toBe(keep);
      const kept = await leadState(keep);
      expect(kept).toMatchObject({ merged_into_lead_id: null, is_archived: false, funnel_stage: "Qualify Lead" });
      expect(kept.cycle).toBeGreaterThan(1);
    });

    it("refuses a consultant Link when both customers' leads are open", async () => {
      const a = await customer("Link Open A");
      const b = await customer("Link Open B");
      await lead(a);
      await lead(b, { stage: "Decision Pending" });
      const plan = await db.transaction().execute((trx) => planMerge(trx, a, b));
      expect(linkAllowed(plan)).toBe(false);
    });
  });
  // Run 4 follow-up: the lead page and customer page queries run here against
  // real Postgres — unit tests mock the database and cannot catch SQL errors
  // such as an ambiguous column across a join.
  describe("Run 4 page queries against real Postgres", () => {
    it("lead page earlier quote notes read lead_legacy_quotes for the lead and a lead merged into it", async () => {
      const c = await customer("Legacy Notes");
      const survivor = await lead(c);
      // A lead already merged into the survivor (archived, merged_into_lead_id
      // set) — one live lead per customer under the enforce migration.
      const loser = await lead(c, { stage: "Lost", closure: "Competitor", archived: true });
      await sql`
        insert into public.lead_legacy_quotes(lead_id,latest_quote_cents,quotation_sent_at,quote_valid_days,latest_quote_note,quotation_breakdown)
        values (${survivor}::uuid,180000,now() - interval '40 days',14,'Synthetic own note','Synthetic breakdown'),
               (${loser}::uuid,90000,null,null,'Synthetic merged note',null)
      `.execute(db);
      await sql`update public.leads set merged_into_lead_id=${survivor}::uuid where id=${loser}::uuid`.execute(db);
      const loserRef = (await sql<{ lead_ref: string }>`select lead_ref from public.leads where id=${loser}::uuid`.execute(db)).rows[0].lead_ref;

      const notes = await loadEarlierQuoteNotes(db, survivor);
      expect(notes).toEqual([
        { leadRef: null, latestQuoteCents: 180000, quotationSentAt: expect.any(Date), quoteValidDays: 14, latestQuoteNote: "Synthetic own note", quotationBreakdown: "Synthetic breakdown" },
        { leadRef: loserRef, latestQuoteCents: 90000, quotationSentAt: null, quoteValidDays: null, latestQuoteNote: "Synthetic merged note", quotationBreakdown: null },
      ]);
      // A lead with no snapshot (its own customer, so no repair work is left behind).
      expect(await loadEarlierQuoteNotes(db, await lead(await customer("Legacy None")))).toEqual([]);
    });

    it("customer page groups a reopened lead's quotes by enquiry with each outcome", async () => {
      const c = await customer("Enquiry Groups");
      const l = await lead(c, { stage: "Lost", closure: "Competitor" });
      const { carried, dropped } = await withDerive(false, async () => ({
        carried: await order(c, l, { status: "quotation_sent" }),
        dropped: await order(c, l, { status: "quotation_sent", createdAt: new Date(Date.now() - 60_000) }),
      }));
      const before = await sql<{ updated_at: Date }>`select updated_at from public.leads where id=${l}::uuid`.execute(db);
      session.current = { user: { id: admin }, profile: { role: "admin" } };
      const reopened = await reopenLead({
        lead_id: l, expected_updated_at: before.rows[0].updated_at.toISOString(), source: "Referral", owner_id: consultant,
        note: "", bring_back: [],
        live_quotes: [{ order_id: carried.id, choice: "carry" }, { order_id: dropped.id, choice: "decline", reason: "Competitor" }],
      });
      expect(reopened.ok).toBe(true);
      const draft = await order(c, l, { draft: true });
      const leadless = await order(c, null, { status: "quotation_sent" });
      const leadRef = (await sql<{ lead_ref: string }>`select lead_ref from public.leads where id=${l}::uuid`.execute(db)).rows[0].lead_ref;

      const { groups, groupedJobIds } = await loadCustomerEnquiryGroups(db, [{ id: l, leadRef, cycle: 2, funnelStage: "Decision Pending" }]);
      expect(groups.map((group) => ({
        cycle: group.cycle, current: group.current, outcome: group.outcome,
        jobs: group.jobs.map((job) => [job.id, job.stage]),
      }))).toEqual([
        { cycle: 2, current: true, outcome: "Decision Pending", jobs: [[carried.id, "quote"]] },
        { cycle: 1, current: false, outcome: "Lost", jobs: [[dropped.id, "declined"]] },
      ]);
      expect(groupedJobIds.has(carried.id) && groupedJobIds.has(dropped.id)).toBe(true);
      // Drafts and lead-less jobs are listed separately on the page.
      expect(groupedJobIds.has(draft.id) || groupedJobIds.has(leadless.id)).toBe(false);
      expect(await loadCustomerEnquiryGroups(db, [])).toEqual({ groups: [], groupedJobIds: new Set() });
    });
  });
});
