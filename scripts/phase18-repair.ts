// Phase 18 data repair (18A steps 1-2, 18B steps 3/4/5/7, 18C step 6). Operator tool, never imported by the app.
//
//   npm run phase18:repair -- --step 1                 # dry run: read-only, writes the report
//   npm run phase18:repair -- --step 1 --rehearse      # applies the report in ONE transaction, always rolls back
//   npm run phase18:repair -- --step 1 --execute       # applies the report's decisions (asks first)
//   npm run phase18:repair -- --step 1 --execute --yes --production   # unattended, production
//   ... --db-url postgresql://jason@127.0.0.1:55439/drapeworks_priority_local   (local cluster)
//   ... --report-dir <dir>                             (default below)
//
// Arguments are strict: only the flags above, each value as the next
// argument (no --flag=value, no positional URL). Without --db-url the target
// is DATABASE_URL (.env = PRODUCTION); --yes against any non-local target also
// needs --production.
//
// Reports are private (they contain names): ~/drapeworks-private/phase18/ for
// production, ~/drapeworks-private/phase18/local/ when --db-url is a local
// host. Never inside the repo.
//
// Step 1 (customer dedup): sweep rows that still point at a merged customer to
// its final survivor; backfill mobile_key; group live, unsuppressed customers
// by key; survivor = Zoho link, then most jobs, then oldest; each other member
// merges when same person and rule A-Z passes, else is kept separate
// (identity_suppressed + note). One report row per non-survivor.
//
// Step 2 (lead -> customer): existing customers first take a Telegram chat id
// from their newest linked lead (when nobody else holds it); then every lead
// without a customer, open-first and newest-first: the customer of its
// appointments (they must agree, else manual), else the live identity holder by
// mobile_key (same person -> link; different name -> a new suppressed customer,
// Telegram not tried), else by Telegram chat, else a new customer from the
// lead (which then holds the identity). Only non-trivial rows are listed.
//
// Step 6 (18C payments; no Zoho calls): copy each deposited order's deposit
// into order_payments (Zoho ledger payment -> zoho, else crm_recorded), the old
// completion checkbox's balance as legacy_checkbox, and list completed orders
// with no balance confirmation as leave-outstanding / settle decisions. See
// scripts/phase18-repair-step6.ts.
//
// Every run is idempotent: after execute, the dry run reports 0 changes.
// Execute reads the decision cells back: a listed row that is missing from the
// report, whose fingerprint changed since the dry run, or whose cell is not a
// known decision, is skipped as undecided.

import "dotenv/config";

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";

import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { Pool } from "pg";

import { lockIdentityKeys } from "../src/lib/customers/identity";
import { mobileKey, normalizeTelegramChatId, PLACEHOLDER_MOBILE_KEYS, samePerson } from "../src/lib/customers/identity-key";
import { deriveLeadFromJobs, mergeLeadsIntoCycles, restoreLeadDerive, suspendLeadDerive } from "../src/lib/customers/lead-merge";
import { executeMerge, planMerge, resetCustomerRepairContext } from "../src/lib/customers/merge";
import type { DB, FulfilmentStatus, LeadClosureReason, LeadFunnelStage, LeadOutcome } from "../src/lib/db/schema";
import { FUNNEL_STAGES } from "../src/lib/leads/funnel-types";
import { toSgDate } from "../src/lib/leads/sg-date";
import { loadJobQuoteFacts } from "../src/lib/orders/quote-facts";
import { UserFacingError } from "../src/lib/user-facing-error";
import { parseRepairArgs, step4Default, type RepairStep as Step, type Step4Choice } from "./phase18-repair-lib";
import { planStep6, postChecks18C, runStep6 } from "./phase18-repair-step6";

type Trx = Transaction<DB>;

// ---------------------------------------------------------------- arguments

function parseArgs() {
  return parseRepairArgs(process.argv, { DATABASE_URL: process.env.DATABASE_URL }, process.cwd());
}


function makeDb(connectionString: string, local: boolean) {
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString, max: 1, ssl: local ? false : { rejectUnauthorized: false } }),
    }),
  });
}

// ---------------------------------------------------------------- report

type ReportRow = { rowId: string; decision: string; fingerprint: string; description: string };

function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

function escapeCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && index + 1 < line.length) {
      current += line[index + 1];
      index += 1;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  // Leading and trailing pipes produce empty edge cells.
  return cells.slice(1, -1);
}

function reportFile(dir: string, step: Step) {
  return path.join(dir, `step-${step}-report.md`);
}

async function writeReport(dir: string, step: Step, header: string[], rows: ReportRow[], info: string[], choices: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const lines = [
    `# Phase 18 repair — step ${step} report`,
    "",
    ...header.map((line) => `- ${line}`),
    "",
    "Each row is one decision. The Decision cell is pre-filled `auto:<choice>` from the default rules;",
    `edit it to override (${choices}). Execute skips, as undecided, any row that is missing from this`,
    "file, has a blank/unknown decision, or whose fingerprint no longer matches the data.",
    "",
    "| Row | Decision | Fingerprint | Decision in plain words |",
    "|---|---|---|---|",
    ...rows.map((row) => `| ${escapeCell(row.rowId)} | ${escapeCell(row.decision)} | ${escapeCell(row.fingerprint)} | ${escapeCell(row.description)} |`),
    "",
  ];
  if (rows.length === 0) lines.push("_No decision rows._", "");
  lines.push("## Information (no decision needed)", "");
  lines.push(...(info.length > 0 ? info.map((line) => `- ${line}`) : ["- none"]), "");
  const file = reportFile(dir, step);
  await fs.writeFile(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return file;
}

/** Singapore calendar date, YYYY-MM-DD. */
function fmtDate(value: Date | string | null | undefined): string {
  return value ? toSgDate(new Date(value)) : "unknown date";
}

/** Integer cents → "S$2,400" / "S$2,400.50". */
function fmtMoney(cents: number | string | null | undefined): string {
  const value = Number(cents ?? 0);
  const whole = value % 100 === 0;
  return `S$${(value / 100).toLocaleString("en-SG", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

// PM 6: a per-consultant go-live note beside the step reports — what each
// consultant will see change when the repair lands (auto-declined quotes,
// backward moves, merged-away leads, new or reactivated leads due today).
type GoLiveKind = "auto-declined" | "backward-move" | "merged-away" | "due-today";
type GoLiveEntry = { consultant: string; kind: GoLiveKind; text: string };

const GO_LIVE_HEADINGS: Record<GoLiveKind, string> = {
  "auto-declined": "Quotes that will be marked declined",
  "backward-move": "Leads that move back to an earlier stage",
  "merged-away": "Leads merged into another lead of the same customer",
  "due-today": "Leads due today (new or reactivated)",
};

async function writeGoLiveNote(dir: string, step: Step, entries: GoLiveEntry[]) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, `golive-step-${step}.json`), `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
  const all: (GoLiveEntry & { step: number })[] = [];
  for (const candidate of [3, 4, 5, 7] as const) {
    try {
      const text = await fs.readFile(path.join(dir, `golive-step-${candidate}.json`), "utf8");
      for (const entry of JSON.parse(text) as GoLiveEntry[]) all.push({ ...entry, step: candidate });
    } catch {
      // That step has no dry run yet.
    }
  }
  const consultants = [...new Set(all.map((entry) => entry.consultant))].sort((a, b) => a.localeCompare(b));
  const lines = [
    "# Phase 18 go-live note — per consultant",
    "",
    `Rebuilt ${new Date().toISOString()} from the latest dry run of each repair step. Private: contains customer names.`,
    "",
  ];
  if (consultants.length === 0) lines.push("_Nothing changes for any consultant._", "");
  for (const consultant of consultants) {
    lines.push(`## ${consultant}`, "");
    for (const kind of Object.keys(GO_LIVE_HEADINGS) as GoLiveKind[]) {
      const items = all.filter((entry) => entry.consultant === consultant && entry.kind === kind);
      if (!items.length) continue;
      lines.push(`### ${GO_LIVE_HEADINGS[kind]} (${items.length})`, "", ...items.map((entry) => `- ${entry.text} _(step ${entry.step})_`), "");
    }
  }
  const file = path.join(dir, "go-live-note.md");
  await fs.writeFile(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return file;
}

async function readReport(dir: string, step: Step): Promise<Map<string, ReportRow>> {
  const file = reportFile(dir, step);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    throw new Error(`Report ${file} does not exist. Run the dry run first.`);
  }
  const rows = new Map<string, ReportRow>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("|") || /^\|\s*-/.test(line)) continue;
    const cells = splitRow(line);
    if (cells.length < 4 || cells[0] === "Row") continue;
    rows.set(cells[0], { rowId: cells[0], decision: cells[1], fingerprint: cells[2], description: cells[3] });
  }
  return rows;
}

/** "auto:merge" -> "merge"; blank/undecided -> null. */
function decisionOf(cell: string | undefined): string | null {
  const value = (cell ?? "").trim().toLowerCase().replace(/^auto:/, "").replace(/\s+/g, "-");
  if (!value || value === "undecided" || value === "?") return null;
  return value;
}

type Decided<T extends string> = { kind: "apply"; choice: T } | { kind: "skip"; reason: string };

function readDecision<T extends string>(
  report: Map<string, ReportRow> | null,
  rowId: string,
  fingerprint: string,
  defaultChoice: T,
  allowed: readonly T[],
): Decided<T> {
  if (!report) return { kind: "apply", choice: defaultChoice };
  const row = report.get(rowId);
  if (!row) return { kind: "skip", reason: "missing from the report (undecided)" };
  if (row.fingerprint !== fingerprint) return { kind: "skip", reason: "data changed since the dry run (fingerprint)" };
  const choice = decisionOf(row.decision);
  if (!choice) return { kind: "skip", reason: "undecided" };
  if (!(allowed as readonly string[]).includes(choice)) return { kind: "skip", reason: `unknown decision "${row.decision}"` };
  return { kind: "apply", choice: choice as T };
}

// ---------------------------------------------------------------- shared reads

async function firstActiveAdmin(db: Kysely<DB> | Trx) {
  const admin = await db.selectFrom("profiles")
    .select(["id", "full_name"])
    .where("role", "=", "admin")
    .where("is_active", "=", true)
    .orderBy("created_at", "asc")
    .limit(1)
    .executeTakeFirst();
  if (!admin) throw new Error("No active admin profile exists for the repair actor");
  return admin;
}

async function setRepairContext(trx: Trx, actorId: string) {
  await sql`set constraints public.orders_lead_customer_id_fkey deferred`.execute(trx);
  await sql`select set_config('app.customer_repair_actor', ${actorId}, true)`.execute(trx);
  // E-N1: only this script marks derivations as repair flips (source
  // 'repair', back-dated to the driving job event, never a conversion).
  await sql`select set_config('app.lead_derive_repair', 'on', true)`.execute(trx);
}

async function clearRepairContext(trx: Trx) {
  await sql`select set_config('app.customer_repair_actor', '', true)`.execute(trx);
  await sql`select set_config('app.lead_derive_repair', '', true)`.execute(trx);
}

const maskKey = (key: string | null) => (key ? `…${key.slice(-4)}` : "no mobile");

type CustomerSnap = {
  id: string;
  name: string;
  mobile: string | null;
  mobile_key: string | null;
  telegram_chat_id: string | null;
  identity_suppressed: boolean;
  merged_into_id: string | null;
  created_at: Date;
};

async function loadCustomers(trx: Trx): Promise<CustomerSnap[]> {
  return trx.selectFrom("customers")
    .select(["id", "name", "mobile", "mobile_key", "telegram_chat_id", "identity_suppressed", "merged_into_id", "created_at"])
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")
    .execute();
}

/** Final survivor through merge chains (A -> B -> C resolves A to C). */
function finalSurvivor(customers: Map<string, CustomerSnap>, id: string): string {
  let current = id;
  const seen = new Set<string>();
  while (customers.get(current)?.merged_into_id && !seen.has(current)) {
    seen.add(current);
    current = customers.get(current)!.merged_into_id!;
  }
  return current;
}

async function mergedReferenceCounts(trx: Trx) {
  const result = await sql<{ orders: number; appointments: number; leads: number }>`
    select
      (select count(*)::int from public.orders o join public.customers c on c.id = o.customer_id where c.merged_into_id is not null) as orders,
      (select count(*)::int from public.appointments a join public.customers c on c.id = a.customer_id where c.merged_into_id is not null) as appointments,
      (select count(*)::int from public.leads l join public.customers c on c.id = l.customer_id where c.merged_into_id is not null) as leads
  `.execute(trx);
  return result.rows[0];
}

/** Repoint orders, then appointments, then leads at each merged customer's final survivor. */
async function sweepMergedReferences(trx: Trx, customers: Map<string, CustomerSnap>) {
  const counts = { orders: 0, appointments: 0, leads: 0 };
  const merged = [...customers.values()].filter((customer) => customer.merged_into_id);
  for (const table of ["orders", "appointments", "leads"] as const) {
    for (const customer of merged) {
      const survivor = finalSurvivor(customers, customer.id);
      const result = await trx.updateTable(table)
        .set({ customer_id: survivor })
        .where("customer_id", "=", customer.id)
        .executeTakeFirst();
      counts[table] += Number(result.numUpdatedRows ?? 0);
    }
  }
  return counts;
}

async function postChecks(trx: Trx) {
  const result = await sql<Record<string, number>>`
    select
      (select count(*)::int from public.leads where customer_id is null) as leads_without_customer,
      (select count(*)::int from (
         select mobile_key from public.customers
          where mobile_key is not null and merged_into_id is null and not identity_suppressed
          group by mobile_key having count(*) > 1) d) as duplicate_mobile_key_groups,
      (select count(*)::int from (
         select telegram_chat_id from public.customers
          where telegram_chat_id is not null and merged_into_id is null and not identity_suppressed
          group by telegram_chat_id having count(*) > 1) d) as duplicate_telegram_groups,
      (select count(*)::int from public.leads l join public.customers c on c.id = l.customer_id where c.merged_into_id is not null) as leads_on_merged_customers,
      (select count(*)::int from public.orders o join public.customers c on c.id = o.customer_id where c.merged_into_id is not null) as orders_on_merged_customers,
      (select count(*)::int from public.appointments a join public.customers c on c.id = a.customer_id where c.merged_into_id is not null) as appointments_on_merged_customers,
      (select count(*)::int from public.orders o join public.leads l on l.id = o.lead_id where o.customer_id is distinct from l.customer_id) as orders_customer_differs_from_lead,
      (select count(*)::int from public.appointments a join public.leads l on l.id = a.lead_id
        where a.status = 'scheduled' and a.customer_id is distinct from l.customer_id) as scheduled_appointments_customer_differs_from_lead
  `.execute(trx);
  const customers = await loadCustomers(trx);
  const keyMismatches = customers.filter((customer) => !customer.merged_into_id && mobileKey(customer.mobile) !== customer.mobile_key).length;
  return { ...result.rows[0], stored_mobile_key_differs_from_recomputed: keyMismatches };
}

function printPostChecks(checks: Record<string, number>, step: Step): boolean {
  console.log("Post-checks:");
  for (const [key, value] of Object.entries(checks)) console.log(`  ${key}: ${value}`);
  const mustBeZero = Object.entries(checks).filter(([key, value]) =>
    value !== 0 && (step === 2 || key !== "leads_without_customer"));
  console.log(mustBeZero.length === 0
    ? `Post-checks clean${step === 1 ? " (leads without a customer are step 2's job)" : ""}.`
    : `Post-checks NOT clean: ${mustBeZero.map(([key, value]) => `${key}=${value}`).join(", ")}`);
  return mustBeZero.length === 0;
}

// 18B post-checks mirror the enforce preflight. They are printed after steps
// 3/4/5/7; intermediate steps may legitimately leave rows for a later step.
async function postChecks18B(trx: Trx) {
  const result = await sql<Record<string, number>>`
    with current_jobs as (
      select o.* from public.orders o
      join public.leads l on l.id = o.lead_id
      where o.lead_cycle = l.cycle and not o.is_draft
    ), bands as (
      select l.id,
        count(*) filter (where j.stage = 'order') as order_jobs,
        count(*) filter (where j.stage = 'quote' and j.current_status = 'quotation_sent') as sent_quotes,
        count(*) filter (where j.stage = 'quote' and j.current_status = 'order_recorded') as draft_quotes,
        count(*) filter (where j.stage = 'declined') as declined_jobs
      from public.leads l
      join current_jobs j on j.lead_id = l.id
      where l.merged_into_lead_id is null
      group by l.id
    )
    select
      (select count(*)::int from (
        select customer_id from public.leads
        where customer_id is not null and not is_archived and merged_into_lead_id is null
        group by customer_id having count(*) > 1
      ) d) as shared_customer_lead_groups,
      (
        (select count(*)::int from public.lead_stage_events where cycle is null)
        + (select count(*)::int from public.lead_interactions where cycle is null)
        + (select count(*)::int from public.appointments where cycle is null)
        + (select count(*)::int from public.appointment_events where cycle is null)
        + (select count(*)::int from public.lead_import_baselines where cycle is null)
      ) as child_rows_null_cycle,
      (select count(*)::int from public.orders where (lead_id is null) <> (lead_cycle is null)) as orders_lead_cycle_pair_mismatch,
      (select count(*)::int from public.leads l
        where l.merged_into_lead_id is null
          and l.funnel_stage in ('Lost', 'Not Qualified')
          and exists (
            select 1 from current_jobs j
            where j.lead_id = l.id and j.stage = 'quote'
              and not exists (select 1 from current_jobs oj where oj.lead_id = l.id and oj.stage = 'order')
          )) as closed_leads_with_live_current_quote,
      -- E-S1: an all-declined current enquiry does not lock the lead, so it
      -- never counts as outside its band.
      (select count(*)::int from public.leads l
        join bands b on b.id = l.id
        where l.merged_into_lead_id is null
          and b.order_jobs + b.sent_quotes + b.draft_quotes > 0
          and not (
            (b.order_jobs > 0 and l.funnel_stage = 'Won')
            or (b.order_jobs = 0 and b.sent_quotes > 0 and l.funnel_stage in ('Decision Pending', 'Collect Deposit'))
            or (b.order_jobs = 0 and b.sent_quotes = 0 and b.draft_quotes > 0 and l.funnel_stage = 'Send Quotation')
          )) as leads_outside_job_band,
      (select count(*)::int from public.orders o
        join public.leads l on l.id = o.lead_id
        where o.stage = 'quote' and not o.is_draft and o.lead_cycle is distinct from l.cycle) as live_quote_jobs_outside_current_cycle
  `.execute(trx);
  return result.rows[0];
}

// ---------------------------------------------------------------- step 1

const STEP1_CHOICES = ["merge", "keep-separate"] as const;
type Step1Choice = (typeof STEP1_CHOICES)[number];

type Step1Row = {
  rowId: string;
  fingerprint: string;
  survivor: CustomerSnap & { jobs: number; zoho: string | null };
  loser: CustomerSnap & { jobs: number; zoho: string | null };
  key: string;
  recommendation: Step1Choice;
  reason: string;
};

type Step1Plan = {
  sweep: { orders: number; appointments: number; leads: number };
  keyBackfills: { id: string; key: string | null }[];
  groups: number;
  rows: Step1Row[];
};

async function planStep1(trx: Trx): Promise<Step1Plan> {
  const customers = await loadCustomers(trx);
  const byId = new Map(customers.map((customer) => [customer.id, customer]));
  const sweep = await mergedReferenceCounts(trx);
  const keyBackfills = customers
    .filter((customer) => !customer.merged_into_id && mobileKey(customer.mobile) !== customer.mobile_key)
    .map((customer) => ({ id: customer.id, key: mobileKey(customer.mobile) }));

  const live = customers.filter((customer) => !customer.merged_into_id && !customer.identity_suppressed);
  const ids = live.map((customer) => customer.id);
  const [jobRows, zohoRows] = ids.length === 0 ? [[], []] : await Promise.all([
    trx.selectFrom("orders").select("customer_id").select(({ fn }) => fn.countAll<number>().as("jobs"))
      .where("customer_id", "in", ids).groupBy("customer_id").execute(),
    trx.selectFrom("customer_zoho_links").select(["customer_id", "zoho_contact_id"]).where("customer_id", "in", ids).execute(),
  ]);
  const jobs = new Map(jobRows.map((row) => [row.customer_id, Number(row.jobs)]));
  const zoho = new Map(zohoRows.map((row) => [row.customer_id, row.zoho_contact_id]));
  const enrich = (customer: CustomerSnap) => ({ ...customer, jobs: jobs.get(customer.id) ?? 0, zoho: zoho.get(customer.id) ?? null });

  const groups = new Map<string, CustomerSnap[]>();
  for (const customer of live) {
    const key = mobileKey(customer.mobile);
    if (key) groups.set(key, [...(groups.get(key) ?? []), customer]);
  }
  const rows: Step1Row[] = [];
  let groupCount = 0;
  for (const [key, members] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (members.length < 2) continue;
    groupCount += 1;
    const ranked = members.map(enrich).sort((a, b) => {
      if (Boolean(a.zoho) !== Boolean(b.zoho)) return a.zoho ? -1 : 1;
      if (a.jobs !== b.jobs) return b.jobs - a.jobs;
      return a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id);
    });
    const survivor = ranked[0];
    for (const loser of ranked.slice(1)) {
      let recommendation: Step1Choice = "keep-separate";
      let reason = "different names";
      if (samePerson(survivor.name, loser.name)) {
        const plan = await planMerge(trx, survivor.id, loser.id);
        if (plan.refusal) {
          reason = plan.refusal;
        } else if (plan.survivorId !== survivor.id) {
          reason = "the merge would pick a different survivor";
        } else {
          recommendation = "merge";
          reason = "same person; Zoho references compatible";
        }
      }
      const fingerprint = fingerprintOf({
        key,
        survivor: [survivor.id, survivor.name, survivor.mobile, survivor.jobs, survivor.zoho],
        loser: [loser.id, loser.name, loser.mobile, loser.jobs, loser.zoho],
        recommendation,
        reason,
      });
      rows.push({ rowId: `S1-${loser.id}`, fingerprint, survivor, loser, key, recommendation, reason });
    }
  }
  void byId;
  return { sweep, keyBackfills, groups: groupCount, rows };
}

function describeStep1(row: Step1Row): string {
  const side = (customer: Step1Row["survivor"]) =>
    `${customer.name} (${maskKey(row.key)}, ${customer.jobs} job${customer.jobs === 1 ? "" : "s"}${customer.zoho ? `, Zoho ${customer.zoho}` : ""})`;
  const verdict = row.recommendation === "merge" ? "**Merge into first**" : "**Keep separate**";
  return `${side(row.survivor)} and ${side(row.loser)} → ${verdict} / ${row.recommendation === "merge" ? "Keep separate" : "Merge into first"} — ${row.reason}`;
}

async function runStep1(trx: Trx, actorId: string, report: Map<string, ReportRow> | null) {
  // Sweep and backfill first: both are rule-only and idempotent.
  const customers = new Map((await loadCustomers(trx)).map((customer) => [customer.id, customer]));
  const swept = await sweepMergedReferences(trx, customers);
  let backfilled = 0;
  for (const customer of customers.values()) {
    if (customer.merged_into_id) continue;
    const key = mobileKey(customer.mobile);
    if (key === customer.mobile_key) continue;
    await trx.updateTable("customers").set({ mobile_key: key }).where("id", "=", customer.id).execute();
    backfilled += 1;
  }

  const plan = await planStep1(trx);
  const applied: string[] = [];
  const skipped: string[] = [];
  const counts = { merge: 0, keepSeparate: 0, undecided: 0 };
  for (const row of plan.rows) {
    const decided = readDecision(report, row.rowId, row.fingerprint, row.recommendation, STEP1_CHOICES);
    if (decided.kind === "skip") {
      counts.undecided += 1;
      skipped.push(`${row.rowId} ${row.loser.name}: ${decided.reason}`);
      continue;
    }
    if (decided.choice === "merge") {
      const merge = await planMerge(trx, row.survivor.id, row.loser.id);
      if (merge.refusal || merge.survivorId !== row.survivor.id) {
        counts.undecided += 1;
        skipped.push(`${row.rowId} ${row.loser.name}: merge refused (${merge.refusal ?? "different survivor"})`);
        continue;
      }
      await executeMerge(trx, merge, actorId, "repair");
      await resetCustomerRepairContext(trx);
      await setRepairContext(trx, actorId);
      counts.merge += 1;
      applied.push(`merged ${row.loser.name} into ${row.survivor.name}`);
    } else {
      await lockIdentityKeys(trx, { mobileKey: row.key });
      await trx.updateTable("customers").set({
        identity_suppressed: true,
        identity_note: `Kept separate from ${row.survivor.name} (same mobile; ${row.reason})`,
      }).where("id", "=", row.loser.id).execute();
      counts.keepSeparate += 1;
      applied.push(`kept ${row.loser.name} separate from ${row.survivor.name}`);
    }
  }
  const changes = swept.orders + swept.appointments + swept.leads + backfilled + counts.merge + counts.keepSeparate;
  return { swept, backfilled, counts, applied, skipped, changes };
}

// ---------------------------------------------------------------- step 2

const STEP2_CHOICES = ["new-customer", "link", "skip"] as const;
type Step2Choice = (typeof STEP2_CHOICES)[number];

type LeadSnap = {
  id: string;
  lead_ref: string;
  name: string;
  mobile: string | null;
  telegram_chat_id: string | null;
  owner_id: string | null;
  open: boolean;
  created_at: Date;
};

type SimCustomer = {
  id: string; // real uuid, or "new:<leadId>" for a customer this run creates
  name: string;
  mobile: string | null;
  mobile_key: string | null;
  telegram_chat_id: string | null;
  identity_suppressed: boolean;
  created_at: Date;
};

type Step2Action =
  | { type: "fill-telegram"; customerId: string; telegram: string }
  | { type: "fill-mobile"; customerId: string; mobile: string; key: string | null }
  | { type: "create"; tempId: string; lead: LeadSnap; key: string | null; telegram: string | null; suppressedNote: string | null }
  | { type: "link"; leadId: string; customerId: string };

type Step2Row = { rowId: string; fingerprint: string; description: string; recommendation: Step2Choice; choices: string };

type Step2Plan = {
  actions: Step2Action[];
  rows: Step2Row[];
  info: string[];
  skipped: string[];
  leadCount: number;
  pendingKeyBackfill: number;
};

async function loadStep2Inputs(trx: Trx) {
  const customers = (await loadCustomers(trx)).filter((customer) => !customer.merged_into_id);
  const leads = (await trx.selectFrom("leads")
    .select(["id", "lead_ref", "name", "mobile", "telegram_chat_id", "owner_id", "lead_status", "is_archived", "created_at"])
    .where("customer_id", "is", null)
    .execute())
    .map((lead) => ({
      id: lead.id,
      lead_ref: lead.lead_ref,
      name: lead.name,
      mobile: lead.mobile,
      telegram_chat_id: lead.telegram_chat_id,
      owner_id: lead.owner_id,
      open: !lead.is_archived && (lead.lead_status === "Active" || lead.lead_status === "Unresponsive"),
      created_at: lead.created_at,
    }))
    .sort((a, b) => Number(b.open) - Number(a.open) || b.created_at.getTime() - a.created_at.getTime() || a.id.localeCompare(b.id));
  const leadIds = leads.map((lead) => lead.id);
  const [appointments, jobs] = leadIds.length === 0 ? [[], []] : await Promise.all([
    trx.selectFrom("appointments").select(["lead_id", "customer_id"]).where("lead_id", "in", leadIds).execute(),
    trx.selectFrom("orders").select(["lead_id", "customer_id"]).where("lead_id", "in", leadIds).execute(),
  ]);
  const linkedTelegram = await trx.selectFrom("leads")
    .select(["customer_id", "telegram_chat_id", "lead_ref", "created_at"])
    .where("customer_id", "is not", null)
    .where("telegram_chat_id", "is not", null)
    .orderBy("created_at", "desc")
    .execute();
  return { customers, leads, appointments, jobs, linkedTelegram };
}

function planStep2(
  inputs: Awaited<ReturnType<typeof loadStep2Inputs>>,
  report: Map<string, ReportRow> | null,
): Step2Plan {
  const state: SimCustomer[] = inputs.customers.map((customer) => ({ ...customer }));
  const byId = new Map(state.map((customer) => [customer.id, customer]));
  const pendingKeyBackfill = inputs.customers.filter((customer) => mobileKey(customer.mobile) !== customer.mobile_key).length;
  const actions: Step2Action[] = [];
  const rows: Step2Row[] = [];
  const info: string[] = [];
  const skipped: string[] = [];
  const holder = (column: "mobile_key" | "telegram_chat_id", value: string | null, exceptId?: string) =>
    value ? state.find((customer) => customer[column] === value && !customer.identity_suppressed && customer.id !== exceptId) : undefined;

  // (b) Existing customers first: a customer without a Telegram chat takes the
  // newest linked lead's chat id when no other live identity row holds it.
  const telegramBackfill = () => {
    const perCustomer = new Map<string, { telegram: string; ref: string }[]>();
    for (const row of inputs.linkedTelegram) {
      const telegram = normalizeTelegramChatId(row.telegram_chat_id);
      if (!telegram || !row.customer_id) continue;
      perCustomer.set(row.customer_id, [...(perCustomer.get(row.customer_id) ?? []), { telegram, ref: row.lead_ref }]);
    }
    for (const customer of state) {
      const candidates = perCustomer.get(customer.id);
      if (!candidates || customer.telegram_chat_id) continue;
      const [newest, ...others] = candidates;
      const owner = holder("telegram_chat_id", newest.telegram, customer.id);
      if (owner) {
        info.push(`${customer.name}: Telegram chat from lead ${newest.ref} not copied — ${owner.name} already holds it.`);
        continue;
      }
      actions.push({ type: "fill-telegram", customerId: customer.id, telegram: newest.telegram });
      customer.telegram_chat_id = newest.telegram;
      for (const other of others.filter((item) => item.telegram !== newest.telegram)) {
        info.push(`${customer.name}: lead ${other.ref} has another Telegram chat (${other.telegram}); the newest lead's chat was kept.`);
      }
    }
  };
  telegramBackfill();

  const appointmentCustomers = new Map<string, Set<string>>();
  for (const row of inputs.appointments) {
    if (!row.lead_id || !row.customer_id) continue;
    appointmentCustomers.set(row.lead_id, (appointmentCustomers.get(row.lead_id) ?? new Set()).add(row.customer_id));
  }
  const jobCustomers = new Map<string, Set<string>>();
  for (const row of inputs.jobs) {
    if (!row.lead_id) continue;
    jobCustomers.set(row.lead_id, (jobCustomers.get(row.lead_id) ?? new Set()).add(row.customer_id));
  }

  const listed = (
    lead: LeadSnap,
    kind: string,
    fingerprintInput: unknown,
    recommendation: Step2Choice,
    choices: readonly Step2Choice[],
    description: string,
  ): Step2Choice | null => {
    const rowId = `S2-${lead.id}-${kind}`;
    const fingerprint = fingerprintOf({ lead: [lead.id, lead.name, lead.mobile, lead.telegram_chat_id], kind, fingerprintInput });
    rows.push({ rowId, fingerprint, description, recommendation, choices: choices.join(" / ") });
    const decided = readDecision(report, rowId, fingerprint, recommendation, choices);
    if (decided.kind === "skip") {
      skipped.push(`${lead.lead_ref} ${lead.name}: ${decided.reason}`);
      return null;
    }
    return decided.choice;
  };

  const link = (lead: LeadSnap, customer: SimCustomer, key: string | null, telegram: string | null) => {
    actions.push({ type: "link", leadId: lead.id, customerId: customer.id });
    // A matched customer gains a missing mobile/Telegram when nobody else holds it.
    if (lead.mobile?.trim() && !customer.mobile && !(key && holder("mobile_key", key, customer.id))) {
      actions.push({ type: "fill-mobile", customerId: customer.id, mobile: lead.mobile.trim(), key });
      customer.mobile = lead.mobile.trim();
      customer.mobile_key = key;
    }
    if (telegram && !customer.telegram_chat_id && !holder("telegram_chat_id", telegram, customer.id)) {
      actions.push({ type: "fill-telegram", customerId: customer.id, telegram });
      customer.telegram_chat_id = telegram;
    }
  };

  const create = (lead: LeadSnap, key: string | null, telegram: string | null, suppressedNote: string | null) => {
    const customer: SimCustomer = {
      id: `new:${lead.id}`,
      name: lead.name.trim() || "Customer",
      mobile: lead.mobile?.trim() || null,
      mobile_key: key,
      telegram_chat_id: telegram && !holder("telegram_chat_id", telegram) ? telegram : null,
      identity_suppressed: suppressedNote !== null,
      created_at: new Date(),
    };
    actions.push({ type: "create", tempId: customer.id, lead, key, telegram: customer.telegram_chat_id, suppressedNote });
    actions.push({ type: "link", leadId: lead.id, customerId: customer.id });
    state.push(customer);
    byId.set(customer.id, customer);
  };

  for (const lead of inputs.leads) {
    const rawMobile = lead.mobile?.trim() ?? "";
    const key = mobileKey(rawMobile);
    const telegram = normalizeTelegramChatId(lead.telegram_chat_id);
    if (rawMobile && !key) {
      const digits = rawMobile.replace(/\D/g, "");
      const placeholder = digits.length >= 8 && PLACEHOLDER_MOBILE_KEYS.has(digits.slice(-8));
      info.push(`${lead.lead_ref} ${lead.name}: mobile "${rawMobile}" is ${placeholder ? "a placeholder number" : "not a usable 8-digit mobile"}; matched on Telegram/new customer only.`);
    }
    if (lead.telegram_chat_id?.trim() && !telegram) {
      info.push(`${lead.lead_ref} ${lead.name}: Telegram chat "${lead.telegram_chat_id}" is not numeric; ignored for matching.`);
    }

    const fromAppointments = [...(appointmentCustomers.get(lead.id) ?? [])].map((id) => byId.get(id)?.id ?? id);
    const fromJobs = [...(jobCustomers.get(lead.id) ?? [])];
    if (fromAppointments.length > 1 || fromJobs.length > 1
      || (fromAppointments.length === 1 && fromJobs.length === 1 && fromAppointments[0] !== fromJobs[0])) {
      listed(lead, "related-conflict", { fromAppointments, fromJobs }, "skip", ["skip"],
        `${lead.lead_ref} ${lead.name}: its appointments/jobs point at different customers (${[...fromAppointments, ...fromJobs].join(", ")}) → **Skip** (fix by hand, then re-run)`);
      continue;
    }
    const related = fromAppointments[0] ?? fromJobs[0];
    if (related) {
      const customer = byId.get(related);
      if (!customer) {
        listed(lead, "related-merged", { related }, "skip", ["skip"],
          `${lead.lead_ref} ${lead.name}: its appointment/job customer ${related} is merged or missing → **Skip** (run step 1, then re-run)`);
        continue;
      }
      link(lead, customer, key, telegram);
      continue;
    }

    const mobileHolder = holder("mobile_key", key);
    if (mobileHolder) {
      if (samePerson(mobileHolder.name, lead.name)) {
        link(lead, mobileHolder, key, telegram);
        continue;
      }
      // Kept-separate customers with this number: the same person links to
      // the existing separate customer instead of a second one.
      const separate = state.find((customer) => customer.identity_suppressed && customer.mobile_key === key && samePerson(customer.name, lead.name));
      if (separate) {
        link(lead, separate, key, telegram);
        continue;
      }
      const choice = listed(lead, "mobile-name-differs", { holder: [mobileHolder.id, mobileHolder.name] }, "new-customer", STEP2_CHOICES,
        `${lead.lead_ref} ${lead.name} (${maskKey(key)}) — that mobile belongs to ${mobileHolder.name} → **New separate customer** / Link to ${mobileHolder.name} / Skip`);
      if (choice === "link") link(lead, mobileHolder, key, telegram);
      else if (choice === "new-customer") create(lead, key, telegram, `Kept separate from ${mobileHolder.name} (same mobile; different name)`);
      continue;
    }

    const telegramHolder = holder("telegram_chat_id", telegram);
    if (telegramHolder) {
      if (samePerson(telegramHolder.name, lead.name)) {
        link(lead, telegramHolder, key, telegram);
        continue;
      }
      const separate = state.find((customer) => customer.identity_suppressed && customer.telegram_chat_id === telegram && samePerson(customer.name, lead.name));
      if (separate) {
        link(lead, separate, key, telegram);
        continue;
      }
      const choice = listed(lead, "telegram-name-differs", { holder: [telegramHolder.id, telegramHolder.name] }, "new-customer", STEP2_CHOICES,
        `${lead.lead_ref} ${lead.name} (Telegram ${telegram}) — that chat belongs to ${telegramHolder.name} → **New separate customer** / Link to ${telegramHolder.name} / Skip`);
      if (choice === "link") link(lead, telegramHolder, key, telegram);
      else if (choice === "new-customer") create(lead, key, telegram, `Kept separate from ${telegramHolder.name} (same Telegram chat; different name)`);
      continue;
    }

    // No live holder of either key. A kept-separate (suppressed) customer that
    // holds the same mobile or Telegram chat and is the same person is that
    // customer, not a new one — e.g. a Telegram-only lead for a person kept
    // separate on mobile.
    const separate = state.find((customer) => customer.identity_suppressed && samePerson(customer.name, lead.name)
      && ((key !== null && customer.mobile_key === key) || (telegram !== null && customer.telegram_chat_id === telegram)));
    if (separate) {
      link(lead, separate, key, telegram);
      continue;
    }
    create(lead, key, telegram, null);
  }

  // (b) again for customers newly linked above (idempotent).
  telegramBackfill();
  return { actions, rows, info, skipped, leadCount: inputs.leads.length, pendingKeyBackfill };
}

async function applyStep2(trx: Trx, actions: Step2Action[]) {
  const realId = new Map<string, string>();
  const resolve = (id: string) => realId.get(id) ?? id;
  const counts = { created: 0, createdSeparate: 0, linked: 0, telegramFilled: 0, mobileFilled: 0 };
  for (const action of actions) {
    if (action.type === "create") {
      await lockIdentityKeys(trx, { mobileKey: action.key, telegramChatId: action.telegram });
      const inserted = await trx.insertInto("customers").values({
        name: action.lead.name.trim() || "Customer",
        mobile: action.lead.mobile?.trim() || null,
        mobile_key: action.key,
        telegram_chat_id: action.telegram,
        identity_suppressed: action.suppressedNote !== null,
        identity_note: action.suppressedNote,
        created_by: action.lead.owner_id,
      }).returning("id").executeTakeFirstOrThrow();
      realId.set(action.tempId, inserted.id);
      if (action.suppressedNote) counts.createdSeparate += 1;
      else counts.created += 1;
    } else if (action.type === "link") {
      // Counted only when a row actually changed (a lead linked since the
      // plan was read is left alone and not reported as linked).
      const result = await trx.updateTable("leads").set({ customer_id: resolve(action.customerId) })
        .where("id", "=", action.leadId).where("customer_id", "is", null).executeTakeFirst();
      if (result.numUpdatedRows > BigInt(0)) counts.linked += 1;
    } else if (action.type === "fill-telegram") {
      await lockIdentityKeys(trx, { telegramChatId: action.telegram });
      const result = await trx.updateTable("customers").set({ telegram_chat_id: action.telegram })
        .where("id", "=", resolve(action.customerId)).where("telegram_chat_id", "is", null).executeTakeFirst();
      if (result.numUpdatedRows > BigInt(0)) counts.telegramFilled += 1;
    } else {
      await lockIdentityKeys(trx, { mobileKey: action.key });
      const result = await trx.updateTable("customers").set({ mobile: action.mobile, mobile_key: action.key })
        .where("id", "=", resolve(action.customerId)).where("mobile", "is", null).executeTakeFirst();
      if (result.numUpdatedRows > BigInt(0)) counts.mobileFilled += 1;
    }
  }
  return counts;
}

// ---------------------------------------------------------------- step 3

type InteractionRollup = {
  unanswered_followups: number;
  last_contact_at: Date | null;
  last_customer_response_at: Date | null;
  last_message_by: string | null;
  lead_status: string;
};

async function snapshotInteractionRollups(trx: Trx, leadIds: string[]): Promise<Map<string, InteractionRollup>> {
  if (leadIds.length === 0) return new Map();
  const rows = await trx.selectFrom("leads")
    .select(["id", "unanswered_followups", "last_contact_at", "last_customer_response_at", "last_message_by", "lead_status"])
    .where("id", "in", leadIds)
    .execute() as (InteractionRollup & { id: string })[];
  return new Map(rows.map((row) => [row.id, {
    unanswered_followups: row.unanswered_followups,
    last_contact_at: row.last_contact_at,
    last_customer_response_at: row.last_customer_response_at,
    last_message_by: row.last_message_by,
    lead_status: row.lead_status,
  }]));
}

function changedInteractionRollups(before: Map<string, InteractionRollup>, after: Map<string, InteractionRollup>): string[] {
  const sameTime = (a: Date | null, b: Date | null) => (a ? a.getTime() : null) === (b ? b.getTime() : null);
  return [...before.entries()].flatMap(([id, prior]) => {
    const current = after.get(id);
    if (!current) return [id];
    return prior.unanswered_followups !== current.unanswered_followups
      || !sameTime(prior.last_contact_at, current.last_contact_at)
      || !sameTime(prior.last_customer_response_at, current.last_customer_response_at)
      || prior.last_message_by !== current.last_message_by
      || prior.lead_status !== current.lead_status
      ? [id]
      : [];
  });
}

const STEP3_CHOICES = ["merge", "skip"] as const;
type Step3Choice = (typeof STEP3_CHOICES)[number];

type Step3Lead = {
  id: string;
  customer_id: string;
  lead_ref: string;
  created_at: Date;
  cycle: number;
  funnel_stage: LeadFunnelStage;
  lead_status: "Active" | "Closed – Lost" | "Closed – Not Qualified" | "Closed – Won" | "Unresponsive";
  owner_id: string | null;
};

type Step3Member = {
  ref: string;
  stage: LeadFunnelStage;
  owner: string;
  created: Date;
  lastActivity: Date | null;
  jobs: number;
};

type Step3Row = {
  rowId: string;
  fingerprint: string;
  customerId: string;
  customerName: string;
  survivorId: string;
  survivorRef: string;
  loserIds: string[];
  loserRefs: string[];
  members: Step3Member[];
  scheduledCount: number;
  recommendation: Step3Choice | "manual";
};

function isOpenLeadStatus(status: Step3Lead["lead_status"]): boolean {
  return status === "Active" || status === "Unresponsive";
}

async function planStep3(trx: Trx) {
  const leads = await trx.selectFrom("leads")
    .select(["id", "customer_id", "lead_ref", "created_at", "cycle", "funnel_stage", "lead_status", "owner_id"])
    .where("merged_into_lead_id", "is", null)
    .where("is_archived", "=", false)
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")
    .execute() as Step3Lead[];
  const byCustomer = new Map<string, Step3Lead[]>();
  for (const lead of leads) {
    if (!lead.customer_id) continue;
    byCustomer.set(lead.customer_id, [...(byCustomer.get(lead.customer_id) ?? []), lead]);
  }
  const groups = [...byCustomer.entries()].filter(([, members]) => members.length > 1);
  if (groups.length === 0) return { rows: [] as Step3Row[], info: [] as string[], groupCount: 0, golive: [] as GoLiveEntry[] };

  const leadIds = groups.flatMap(([, members]) => members.map((lead) => lead.id));
  const customerIds = groups.map(([customerId]) => customerId);
  const [customers, interactionRows, stageRows, scheduledRows, jobRows, profiles] = await Promise.all([
    trx.selectFrom("customers").select(["id", "name"]).where("id", "in", customerIds).execute(),
    sql<{ lead_id: string; last_at: Date | null }>`
      select lead_id, max(occurred_at) as last_at
        from public.lead_interactions
       where lead_id = any(${leadIds}::uuid[])
       group by lead_id
    `.execute(trx).then((result) => result.rows),
    sql<{ lead_id: string; last_at: Date | null }>`
      select lead_id, max(changed_at) as last_at
        from public.lead_stage_events
       where lead_id = any(${leadIds}::uuid[])
       group by lead_id
    `.execute(trx).then((result) => result.rows),
    sql<{ lead_id: string; count: number }>`
      select lead_id, count(*)::int as count
        from public.appointments
       where lead_id = any(${leadIds}::uuid[]) and status = 'scheduled'
       group by lead_id
    `.execute(trx).then((result) => result.rows),
    trx.selectFrom("orders")
      .select(["id", "lead_id", "lead_cycle", "current_status", "declined_at", "is_draft"])
      .where("lead_id", "in", leadIds)
      .execute(),
    trx.selectFrom("profiles").select(["id", "full_name"]).execute(),
  ]);
  const customerName = new Map(customers.map((customer) => [customer.id, customer.name]));
  const lastInteraction = new Map(interactionRows.map((row) => [row.lead_id, row.last_at ? new Date(row.last_at).getTime() : 0]));
  const lastStage = new Map(stageRows.map((row) => [row.lead_id, row.last_at ? new Date(row.last_at).getTime() : 0]));
  const scheduledByLead = new Map(scheduledRows.map((row) => [row.lead_id, Number(row.count)]));
  const ownerName = new Map(profiles.map((profile) => [profile.id, profile.full_name ?? profile.id]));
  const jobsByLead = new Map<string, typeof jobRows>();
  for (const job of jobRows) {
    if (!job.lead_id) continue;
    jobsByLead.set(job.lead_id, [...(jobsByLead.get(job.lead_id) ?? []), job]);
  }
  const ownerOf = (lead: Step3Lead) => lead.owner_id ? ownerName.get(lead.owner_id) ?? lead.owner_id : "(unassigned)";

  const rows: Step3Row[] = [];
  const golive: GoLiveEntry[] = [];
  const mergedAwayByOwner = new Map<string, number>();
  for (const [customerId, members] of groups.sort(([a], [b]) => a.localeCompare(b))) {
    const open = members.filter((lead) => isOpenLeadStatus(lead.lead_status));
    const survivor = (open.length > 0 ? [...open].sort((a, b) =>
      (lastInteraction.get(b.id) ?? 0) - (lastInteraction.get(a.id) ?? 0)
      || b.created_at.getTime() - a.created_at.getTime()
      || a.id.localeCompare(b.id),
    )[0] : [...members].sort((a, b) =>
      b.created_at.getTime() - a.created_at.getTime() || a.id.localeCompare(b.id),
    )[0]);
    const losers = members.filter((lead) => lead.id !== survivor.id);
    const scheduledCount = members.reduce((sum, lead) => sum + (scheduledByLead.get(lead.id) ?? 0), 0);
    const name = customerName.get(customerId) ?? customerId;
    for (const loser of losers) {
      const owner = ownerOf(loser);
      mergedAwayByOwner.set(owner, (mergedAwayByOwner.get(owner) ?? 0) + 1);
      if (scheduledCount <= 1) {
        golive.push({ consultant: owner, kind: "merged-away", text: `${loser.lead_ref} (${name}, ${loser.funnel_stage}) is merged into ${survivor.lead_ref} as an earlier enquiry and leaves your list.` });
      }
    }
    const fingerprint = fingerprintOf({
      customerId,
      survivorId: survivor.id,
      leads: members.map((lead) => [
        lead.id, lead.lead_ref, lead.created_at, lead.cycle, lead.funnel_stage, lead.lead_status,
        lastInteraction.get(lead.id) ?? 0, scheduledByLead.get(lead.id) ?? 0,
        (jobsByLead.get(lead.id) ?? []).map((job) => [job.id, job.lead_cycle, job.current_status, job.declined_at, job.is_draft]),
      ]),
    });
    const lastActivity = (lead: Step3Lead) => {
      const at = Math.max(lastInteraction.get(lead.id) ?? 0, lastStage.get(lead.id) ?? 0);
      return at > 0 ? new Date(at) : null;
    };
    rows.push({
      rowId: `S3-${customerId}`,
      fingerprint,
      customerId,
      customerName: name,
      survivorId: survivor.id,
      survivorRef: survivor.lead_ref,
      loserIds: losers.map((lead) => lead.id),
      loserRefs: losers.map((lead) => lead.lead_ref),
      members: [survivor, ...losers.sort((a, b) => a.created_at.getTime() - b.created_at.getTime())].map((lead) => ({
        ref: lead.lead_ref,
        stage: lead.funnel_stage,
        owner: ownerOf(lead),
        created: lead.created_at,
        lastActivity: lastActivity(lead),
        jobs: (jobsByLead.get(lead.id) ?? []).length,
      })),
      scheduledCount,
      recommendation: scheduledCount > 1 ? "manual" : "merge",
    });
  }

  const info = [...mergedAwayByOwner.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([owner, count]) => `Queue impact — ${owner}: ${count} lead${count === 1 ? "" : "s"} merged into another lead of the same customer.`);
  return { rows, info, groupCount: groups.length, golive };
}

function describeStep3Member(member: Step3Member): string {
  const jobs = `${member.jobs} quote${member.jobs === 1 ? "" : "s"}/order${member.jobs === 1 ? "" : "s"}`;
  return `${member.ref} (${member.stage}, owner ${member.owner}, created ${fmtDate(member.created)}, last activity ${member.lastActivity ? fmtDate(member.lastActivity) : "none"}, ${jobs})`;
}

function describeStep3(row: Step3Row): string {
  const [survivor, ...losers] = row.members;
  const merged = losers.map(describeStep3Member).join("; ");
  if (row.recommendation === "manual") {
    return `${row.customerName}: ${merged} would be merged into ${describeStep3Member(survivor)}, but the leads have ${row.scheduledCount} scheduled appointments → **Manual** (skipped; resolve the appointments first)`;
  }
  return `${row.customerName}: ${merged} merged into ${describeStep3Member(survivor)}. ${survivor.ref} keeps working; the others become its earlier enquiries and are archived with a "merged" note → **Merge** / Skip`;
}

async function runStep3(trx: Trx, actorId: string, report: Map<string, ReportRow> | null) {
  const plan = await planStep3(trx);
  // E3: a merge renumbers the survivor's rows together with its cycle, so the
  // current-cycle interaction content — and therefore every refreshed rollup —
  // must be identical afterwards.
  const rollupsBefore = await snapshotInteractionRollups(trx, plan.rows.map((row) => row.survivorId));
  const counts = { mergedGroups: 0, mergedLeads: 0, manual: 0, undecided: 0 };
  const applied: string[] = [];
  const skipped: string[] = [];
  // E-B1: no per-row derivation while enquiries are renumbered; each merge
  // derives its survivor once against the final layout.
  const previousSuspend = await suspendLeadDerive(trx);
  for (const row of plan.rows) {
    if (row.recommendation === "manual") {
      counts.manual += 1;
      skipped.push(`${row.rowId}: manual — ${row.scheduledCount} scheduled appointments`);
      continue;
    }
    const decided = readDecision(report, row.rowId, row.fingerprint, "merge", STEP3_CHOICES);
    if (decided.kind === "skip" || decided.choice === "skip") {
      counts.undecided += 1;
      skipped.push(`${row.rowId}: ${decided.kind === "skip" ? decided.reason : "operator chose skip"}`);
      continue;
    }
    try {
      const merged = await mergeLeadsIntoCycles(trx, {
        survivorId: row.survivorId,
        loserIds: row.loserIds,
        actorId,
        source: "repair",
      });
      counts.mergedGroups += 1;
      counts.mergedLeads += merged.loserIds.length;
      applied.push(`${row.customerName}: merged ${row.loserRefs.join(", ")} into ${row.survivorRef}; ${row.survivorRef} is now on enquiry ${merged.survivorCycle}`);
    } catch (error) {
      if (error instanceof UserFacingError) {
        counts.undecided += 1;
        skipped.push(`${row.rowId}: ${error.message}`);
        continue;
      }
      throw error;
    }
  }
  await restoreLeadDerive(trx, previousSuspend);
  const rollupsAfter = await snapshotInteractionRollups(trx, plan.rows.map((row) => row.survivorId));
  const changed = changedInteractionRollups(rollupsBefore, rollupsAfter);
  if (changed.length > 0) {
    throw new Error(`step 3 altered interaction rollups for survivors ${changed.join(", ")}; rolling back`);
  }
  return { counts, applied, skipped, changes: counts.mergedLeads };
}

// ---------------------------------------------------------------- shared 18B job derivation

type RepairJob = {
  id: string;
  display_id: string;
  customer_id: string;
  lead_id: string | null;
  lead_cycle: number | null;
  consultant_id: string | null;
  created_at: Date;
  current_status: FulfilmentStatus;
  declined_at: Date | null;
  declined_by: string | null;
  declined_reason: LeadClosureReason | null;
  is_draft: boolean;
  stage: string;
};

const repairJobColumns = [
  "id", "display_id", "customer_id", "lead_id", "lead_cycle", "consultant_id",
  "created_at", "current_status", "declined_at", "declined_by", "declined_reason", "is_draft", "stage",
] as const;

type JobEvent = { created_at: Date; created_by: string | null; id: string };

async function latestJobEvents(trx: Trx, orderIds: string[]): Promise<Map<string, JobEvent>> {
  if (orderIds.length === 0) return new Map();
  const rows = await trx.selectFrom("order_status_events")
    .select(["order_id", "created_at", "created_by", "id"])
    .where("order_id", "in", orderIds)
    .execute();
  const latest = new Map<string, JobEvent>();
  for (const row of rows) {
    const current = latest.get(row.order_id);
    if (!current
      || row.created_at.getTime() > current.created_at.getTime()
      || (row.created_at.getTime() === current.created_at.getTime() && row.id > current.id)) {
      latest.set(row.order_id, { created_at: row.created_at, created_by: row.created_by, id: row.id });
    }
  }
  return latest;
}

function jobActivityAt(job: RepairJob, events: Map<string, JobEvent>): number {
  return (events.get(job.id)?.created_at ?? job.declined_at ?? job.created_at).getTime();
}

function drivingJob(jobs: RepairJob[], events: Map<string, JobEvent>): RepairJob {
  return [...jobs].sort((a, b) =>
    jobActivityAt(b, events) - jobActivityAt(a, events) || b.id.localeCompare(a.id),
  )[0];
}

type DerivedBand = {
  target: LeadFunnelStage;
  outcome: LeadOutcome | null;
  closureReason: LeadClosureReason | null;
  inBand: boolean;
  driving: RepairJob;
  /** All current-enquiry jobs declined: Lost/NQ band, but not locked (E-S1). */
  unlocked: boolean;
};

function deriveBandForLead(
  funnelStage: LeadFunnelStage,
  currentJobsInput: RepairJob[],
  events: Map<string, JobEvent>,
): DerivedBand | null {
  const currentJobs = currentJobsInput.filter((job) => !job.is_draft);
  const orderJobs = currentJobs.filter((job) => job.stage === "order");
  const sentQuotes = currentJobs.filter((job) => job.stage === "quote" && job.current_status === "quotation_sent");
  const draftQuotes = currentJobs.filter((job) => job.stage === "quote" && job.current_status === "order_recorded");
  const declinedJobs = currentJobs.filter((job) => job.stage === "declined");
  if (orderJobs.length + sentQuotes.length + draftQuotes.length + declinedJobs.length === 0) return null;

  if (orderJobs.length > 0) {
    const target: LeadFunnelStage = "Won";
    return {
      target,
      outcome: "Customer Confirmed",
      closureReason: null,
      inBand: funnelStage === "Won",
      driving: drivingJob(orderJobs, events),
      unlocked: false,
    };
  }
  if (sentQuotes.length > 0) {
    return {
      target: "Decision Pending",
      outcome: "Quotation Sent",
      closureReason: null,
      inBand: funnelStage === "Decision Pending" || funnelStage === "Collect Deposit",
      driving: drivingJob(sentQuotes, events),
      unlocked: false,
    };
  }
  if (draftQuotes.length > 0) {
    return {
      target: "Send Quotation",
      outcome: null,
      closureReason: null,
      inBand: funnelStage === "Send Quotation",
      driving: drivingJob(draftQuotes, events),
      unlocked: false,
    };
  }
  const driving = drivingJob(declinedJobs, events);
  return {
    target: "Lost",
    outcome: "Customer Declined",
    closureReason: driving.declined_reason ?? "Other",
    inBand: funnelStage === "Lost" || funnelStage === "Not Qualified",
    driving,
    unlocked: true,
  };
}

async function declineQuoteJob(
  trx: Trx,
  job: Pick<RepairJob, "id" | "current_status">,
  actorId: string,
  reason: LeadClosureReason,
  declinedNote: string,
): Promise<boolean> {
  const current = await trx.selectFrom("orders")
    .select(["id", "declined_at"])
    .where("id", "=", job.id)
    .forUpdate()
    .executeTakeFirst();
  if (!current || current.declined_at) return false;
  await trx.insertInto("order_status_events").values({
    order_id: job.id,
    status: job.current_status,
    note: `[QUOTE DECLINED] ${reason} — ${declinedNote}`,
    created_by: actorId,
  }).execute();
  await trx.updateTable("orders").set({
    declined_at: new Date(),
    declined_by: actorId,
    declined_reason: reason,
    declined_note: declinedNote,
  }).where("id", "=", job.id).execute();
  return true;
}

// ---------------------------------------------------------------- step 4

const STEP4_CHOICES = ["decline", "carry"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * DAY_MS;

type Step4Customer = { id: string; name: string; mobile: string | null };
type Step4Lead = {
  id: string;
  lead_ref: string;
  customer_id: string;
  cycle: number;
  funnel_stage: LeadFunnelStage;
  lead_status: Step3Lead["lead_status"];
  owner_id: string | null;
  created_at: Date;
  first_initiated_at: Date | null;
};

type Step4Assignment = {
  job: RepairJob;
  groupIndex: number;
  targetCycle: number;
  finalCycle: number;
  livePastQuote: boolean;
};

type Step4CustomerPlan = {
  customer: Step4Customer;
  existingLead: Step4Lead | null;
  groups: RepairJob[][];
  assignments: Step4Assignment[];
  finalCycle: number;
  newLead: null | {
    ownerId: string;
    ownerName: string;
    funnelStage: LeadFunnelStage;
    outcome: LeadOutcome | null;
    closureReason: LeadClosureReason | null;
    firstInitiatedAt: Date;
  };
};

type Step4Row = {
  rowId: string;
  fingerprint: string;
  jobId: string;
  displayId: string;
  customerName: string;
  targetCycle: number;
  finalCycle: number;
  createdAt: Date;
  sentAt: Date | null;
  valueCents: number;
  consultant: string;
  lead: { ref: string; stage: LeadFunnelStage; open: boolean; lastActivity: Date | null; cycleStart: Date; isNew: boolean };
  recommendation: Step4Choice;
  why: string;
};

function groupJobsByThirtyDays(jobs: RepairJob[]): RepairJob[][] {
  const groups: RepairJob[][] = [];
  for (const job of jobs) {
    const current = groups[groups.length - 1];
    const previous = current?.[current.length - 1];
    if (!current || !previous || job.created_at.getTime() - previous.created_at.getTime() > THIRTY_DAYS_MS) {
      groups.push([job]);
    } else {
      current.push(job);
    }
  }
  return groups;
}

const CLOSED_STAGES: readonly LeadFunnelStage[] = ["Won", "Lost", "Not Qualified"];

async function planStep4(trx: Trx) {
  const jobs = await trx.selectFrom("orders")
    .select(repairJobColumns)
    .where("lead_id", "is", null)
    .where("is_draft", "=", false)
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")
    .execute() as RepairJob[];
  if (jobs.length === 0) {
    return { customers: [] as Step4CustomerPlan[], rows: [] as Step4Row[], info: [] as string[], jobCount: 0, golive: [] as GoLiveEntry[] };
  }

  const customerIds = [...new Set(jobs.map((job) => job.customer_id))];
  const [customers, leadRows, profiles, events, quoteFacts] = await Promise.all([
    trx.selectFrom("customers").select(["id", "name", "mobile"]).where("id", "in", customerIds).execute() as Promise<Step4Customer[]>,
    trx.selectFrom("leads")
      .select(["id", "lead_ref", "customer_id", "cycle", "funnel_stage", "lead_status", "owner_id", "created_at", "first_initiated_at"])
      .where("customer_id", "in", customerIds)
      .where("merged_into_lead_id", "is", null)
      .where("is_archived", "=", false)
      .orderBy("created_at", "desc")
      .execute() as Promise<Step4Lead[]>,
    trx.selectFrom("profiles").select(["id", "full_name", "is_active", "is_presales_owner"]).execute(),
    latestJobEvents(trx, jobs.map((job) => job.id)),
    loadJobQuoteFacts(trx, jobs.map((job) => job.id)),
  ]);
  const leadIds = leadRows.map((lead) => lead.id);
  const [cycleStarts, lastActivity] = leadIds.length ? await Promise.all([
    sql<{ lead_id: string; started_at: Date | null }>`
      select l.id as lead_id, min(e.changed_at) as started_at
        from public.leads l
        left join public.lead_stage_events e on e.lead_id = l.id and e.cycle = l.cycle
       where l.id = any(${leadIds}::uuid[])
       group by l.id
    `.execute(trx).then((result) => new Map(result.rows.map((row) => [row.lead_id, row.started_at ? new Date(row.started_at) : null]))),
    sql<{ lead_id: string; last_at: Date | null }>`
      select l.id as lead_id, greatest(
        (select max(i.occurred_at) from public.lead_interactions i where i.lead_id = l.id),
        (select max(e.changed_at) from public.lead_stage_events e where e.lead_id = l.id)
      ) as last_at
        from public.leads l
       where l.id = any(${leadIds}::uuid[])
    `.execute(trx).then((result) => new Map(result.rows.map((row) => [row.lead_id, row.last_at ? new Date(row.last_at) : null]))),
  ]) : [new Map<string, Date | null>(), new Map<string, Date | null>()];
  const customerById = new Map(customers.map((customer) => [customer.id, customer]));
  const leadsByCustomer = new Map<string, Step4Lead[]>();
  for (const lead of leadRows) {
    leadsByCustomer.set(lead.customer_id, [...(leadsByCustomer.get(lead.customer_id) ?? []), lead]);
  }
  const profileName = new Map(profiles.map((profile) => [profile.id, profile.full_name ?? profile.id]));
  const activeProfiles = new Map(profiles.filter((profile) => profile.is_active).map((profile) => [profile.id, profile]));
  const presales = profiles.find((profile) => profile.is_active && profile.is_presales_owner) ?? profiles.find((profile) => profile.is_active);
  if (!presales) throw new Error("No active profile can own a repaired lead");
  const now = new Date();

  const rows: Step4Row[] = [];
  const info: string[] = [];
  const golive: GoLiveEntry[] = [];
  const customerPlans: Step4CustomerPlan[] = [];
  for (const customerId of customerIds.sort()) {
    const customer = customerById.get(customerId);
    if (!customer) continue;
    const customerJobs = jobs.filter((job) => job.customer_id === customerId);
    const groups = groupJobsByThirtyDays(customerJobs);
    const existingLead = (leadsByCustomer.get(customerId) ?? [])[0] ?? null;
    const firstCycle = existingLead ? existingLead.cycle : 1;
    const finalCycle = existingLead ? existingLead.cycle + groups.length : groups.length;
    const assignments: Step4Assignment[] = [];
    groups.forEach((group, groupIndex) => {
      const targetCycle = firstCycle + groupIndex;
      for (const job of group) {
        const livePastQuote = job.stage === "quote" && targetCycle !== finalCycle;
        assignments.push({ job, groupIndex, targetCycle, finalCycle, livePastQuote });
      }
    });

    let newLead: Step4CustomerPlan["newLead"] = null;
    if (!existingLead) {
      const currentGroup = groups[groups.length - 1];
      const band = deriveBandForLead("Qualify Lead", currentGroup, events);
      const latest = [...customerJobs].sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id.localeCompare(a.id))[0];
      const ownerProfile = latest.consultant_id ? activeProfiles.get(latest.consultant_id) : undefined;
      const owner = ownerProfile ?? presales;
      newLead = {
        ownerId: owner.id,
        ownerName: owner.full_name ?? owner.id,
        funnelStage: band?.target ?? "Send Quotation",
        outcome: band?.outcome ?? null,
        closureReason: band?.closureReason ?? null,
        firstInitiatedAt: customerJobs[0].created_at,
      };
    }

    const leadFacts: Step4Row["lead"] = existingLead
      ? {
        ref: existingLead.lead_ref,
        stage: existingLead.funnel_stage,
        open: existingLead.lead_status === "Active" || existingLead.lead_status === "Unresponsive",
        lastActivity: lastActivity.get(existingLead.id) ?? null,
        cycleStart: cycleStarts.get(existingLead.id)
          ?? (existingLead.cycle === 1 ? existingLead.first_initiated_at ?? existingLead.created_at : existingLead.created_at),
        isNew: false,
      }
      : {
        ref: "a new lead",
        stage: newLead!.funnelStage,
        open: !CLOSED_STAGES.includes(newLead!.funnelStage),
        lastActivity: null,
        cycleStart: groups[groups.length - 1][0].created_at,
        isNew: true,
      };

    for (const assignment of assignments.filter((entry) => entry.livePastQuote)) {
      // Keep the fingerprint to stable facts about the job, customer and
      // lead. The target/final cycle numbers are derived from the lead
      // renumbering that execute itself performs, so including them makes a
      // decided row look undecided while that same execute is being applied.
      const fingerprint = fingerprintOf({
        jobId: assignment.job.id,
        customerId,
        currentStatus: assignment.job.current_status,
        stage: assignment.job.stage,
        declinedAt: assignment.job.declined_at,
        isDraft: assignment.job.is_draft,
        lead: existingLead ? [existingLead.id, existingLead.lead_status] : null,
      });
      const facts = quoteFacts.get(assignment.job.id);
      const consultant = assignment.job.consultant_id ? profileName.get(assignment.job.consultant_id) ?? assignment.job.consultant_id : "(no consultant)";
      const decided = step4Default({ leadOpen: leadFacts.open, quoteCreatedAt: assignment.job.created_at, cycleStart: leadFacts.cycleStart, now });
      rows.push({
        rowId: `S4-${assignment.job.id}`,
        fingerprint,
        jobId: assignment.job.id,
        displayId: assignment.job.display_id,
        customerName: customer.name,
        targetCycle: assignment.targetCycle,
        finalCycle: assignment.finalCycle,
        createdAt: assignment.job.created_at,
        sentAt: assignment.job.current_status === "quotation_sent" ? facts?.sentAt ?? null : null,
        valueCents: facts?.totalCents ?? 0,
        consultant,
        lead: leadFacts,
        recommendation: decided.choice,
        why: decided.why,
      });
      if (decided.choice === "decline") {
        golive.push({ consultant, kind: "auto-declined", text: `${assignment.job.display_id} (${customer.name}, ${fmtMoney(facts?.totalCents ?? 0)}, created ${fmtDate(assignment.job.created_at)}) — ${decided.why}.` });
      }
    }

    const jobAges = customerJobs.map((job) => Math.max(0, Math.floor((now.getTime() - job.created_at.getTime()) / DAY_MS)));
    const oldest = Math.max(...jobAges);
    info.push(existingLead
      ? `${customer.name}: ${customerJobs.length} quote${customerJobs.length === 1 ? "" : "s"}/order${customerJobs.length === 1 ? "" : "s"} without a lead are filed into ${groups.length} earlier enquir${groups.length === 1 ? "y" : "ies"} of ${existingLead.lead_ref}; its current enquiry becomes enquiry ${finalCycle}.`
      : `${customer.name}: ${customerJobs.length} quote${customerJobs.length === 1 ? "" : "s"}/order${customerJobs.length === 1 ? "" : "s"} without a lead, in ${groups.length} enquir${groups.length === 1 ? "y" : "ies"}, create a ${newLead?.funnelStage} lead owned by ${newLead?.ownerName}; oldest is ${oldest} days old.`);
    if (newLead) {
      info.push(`Queue impact — ${newLead.ownerName}: new ${newLead.funnelStage} lead for ${customer.name}, oldest quote/order ${oldest} days old.`);
      if (newLead.funnelStage === "Decision Pending" || newLead.funnelStage === "Send Quotation") {
        golive.push({ consultant: newLead.ownerName, kind: "due-today", text: `New ${newLead.funnelStage} lead for ${customer.name} (from quotes/orders that had no lead), due today.` });
      }
    }
    customerPlans.push({ customer, existingLead, groups, assignments, finalCycle, newLead });
  }
  return { customers: customerPlans, rows, info, jobCount: jobs.length, golive };
}

function describeStep4(row: Step4Row): string {
  const quote = `${row.displayId} (created ${fmtDate(row.createdAt)}, ${row.sentAt ? `sent ${fmtDate(row.sentAt)}` : "not sent"}, ${fmtMoney(row.valueCents)}, consultant ${row.consultant})`;
  const lead = row.lead.isNew
    ? `a new ${row.lead.stage} lead`
    : `${row.lead.ref} (${row.lead.stage}, last activity ${row.lead.lastActivity ? fmtDate(row.lead.lastActivity) : "none"})`;
  const decline = `**Decline** — the quote is filed under earlier enquiry ${row.targetCycle} and marked declined`;
  const carry = `**Carry** — the quote joins ${row.lead.isNew ? "the lead's" : `${row.lead.ref}'s`} current enquiry ${row.finalCycle} and stays live`;
  const [first, second] = row.recommendation === "carry" ? [carry, decline.replace("**Decline**", "Decline")] : [decline, carry.replace("**Carry**", "Carry")];
  return `${row.customerName}: live quote ${quote}; customer's lead ${lead}. Default because ${row.why}: ${first} / ${second}`;
}

async function shiftLeadCycleRows(trx: Trx, leadId: string, fromCycle: number, shift: number) {
  if (shift === 0) return;
  for (const table of ["lead_stage_events", "lead_interactions", "appointments", "appointment_events", "lead_import_baselines"] as const) {
    await sql`
      update ${sql.table(`public.${table}`)}
         set cycle = cycle + ${shift}
       where lead_id = ${leadId}::uuid
         and cycle >= ${fromCycle}
    `.execute(trx);
  }
  await sql`
    update public.orders
       set lead_cycle = lead_cycle + ${shift}
     where lead_id = ${leadId}::uuid
       and lead_cycle >= ${fromCycle}
  `.execute(trx);
}

const nextRepairLeadRef = () => `MN-${Date.now()}-${randomBytes(3).toString("hex")}`;

async function runStep4(trx: Trx, actorId: string, report: Map<string, ReportRow> | null) {
  const plan = await planStep4(trx);
  const rowByJob = new Map(plan.rows.map((row) => [row.jobId, row]));
  type Step4Decision = { targetCycle: number; decline: boolean; skip: boolean; reason?: string };
  // Resolve every report row before the first write. Cycle renumbering is part
  // of this execute, so a decision must never be re-evaluated after an earlier
  // write in the same pass has changed the lead's cycle numbers.
  const decisionsByCustomer = new Map<string, Map<string, Step4Decision>>();
  for (const customerPlan of plan.customers) {
    const decisions = new Map<string, Step4Decision>();
    for (const assignment of customerPlan.assignments) {
      if (!assignment.livePastQuote) {
        decisions.set(assignment.job.id, { targetCycle: assignment.targetCycle, decline: false, skip: false });
        continue;
      }
      const row = rowByJob.get(assignment.job.id)!;
      const decided = readDecision(report, row.rowId, row.fingerprint, row.recommendation, STEP4_CHOICES);
      if (decided.kind === "skip") {
        decisions.set(assignment.job.id, { targetCycle: assignment.targetCycle, decline: false, skip: true, reason: decided.reason });
      } else if (decided.choice === "carry") {
        decisions.set(assignment.job.id, { targetCycle: assignment.finalCycle, decline: false, skip: false });
      } else {
        decisions.set(assignment.job.id, { targetCycle: assignment.targetCycle, decline: true, skip: false });
      }
    }
    decisionsByCustomer.set(customerPlan.customer.id, decisions);
  }
  // E3: an existing lead's rows renumber up together, so its refreshed
  // interaction rollups must be identical afterwards.
  const rollupsBefore = await snapshotInteractionRollups(
    trx,
    plan.customers.flatMap((customer) => customer.existingLead ? [customer.existingLead.id] : []),
  );
  const counts = { newLeads: 0, renumberedLeads: 0, jobsFiled: 0, declined: 0, carried: 0, undecided: 0, customersSkipped: 0 };
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const customerPlan of plan.customers) {
    const decisions = decisionsByCustomer.get(customerPlan.customer.id)!;
    if (!customerPlan.assignments.some((assignment) => !decisions.get(assignment.job.id)?.skip)) {
      counts.customersSkipped += 1;
      skipped.push(`${customerPlan.customer.name}: every decision is undecided; customer left unchanged`);
      continue;
    }

    // E-B1: no per-row derivation while this customer's enquiries are
    // renumbered; the lead is derived once after leads.cycle is final.
    const previousSuspend = await suspendLeadDerive(trx);
    let leadId: string;
    if (customerPlan.existingLead) {
      leadId = customerPlan.existingLead.id;
      await shiftLeadCycleRows(trx, leadId, customerPlan.existingLead.cycle, customerPlan.groups.length);
      counts.renumberedLeads += 1;
    } else {
      const insert = await trx.insertInto("leads").values({
        customer_id: customerPlan.customer.id,
        lead_ref: nextRepairLeadRef(),
        name: customerPlan.customer.name,
        mobile: customerPlan.customer.mobile,
        contact_channel: "Other",
        lead_status: "Active",
        source: "Existing Customer",
        owner_id: customerPlan.newLead!.ownerId,
        assigned_consultant_id: customerPlan.newLead!.ownerId,
        funnel_stage: customerPlan.newLead!.funnelStage,
        last_outcome: customerPlan.newLead!.outcome,
        closure_reason: customerPlan.newLead!.closureReason,
        first_initiated_at: customerPlan.newLead!.firstInitiatedAt,
        next_action_date: customerPlan.newLead!.funnelStage === "Decision Pending" || customerPlan.newLead!.funnelStage === "Send Quotation"
          ? sql`(now() at time zone 'Asia/Singapore')::date` as never
          : null,
        cycle: customerPlan.finalCycle,
      }).returning("id").executeTakeFirstOrThrow();
      leadId = insert.id;
      counts.newLeads += 1;
    }

    for (const assignment of customerPlan.assignments) {
      const decision = decisions.get(assignment.job.id)!;
      if (decision.skip) {
        counts.undecided += 1;
        skipped.push(`${assignment.job.display_id}: ${decision.reason ?? "undecided"}`);
        continue;
      }
      const updated = await trx.updateTable("orders")
        .set({ lead_id: leadId, lead_cycle: decision.targetCycle })
        .where("id", "=", assignment.job.id)
        .where("lead_id", "is", null)
        .returning("id")
        .executeTakeFirst();
      if (!updated) {
        skipped.push(`${assignment.job.display_id}: already linked by another writer`);
        continue;
      }
      counts.jobsFiled += 1;
      if (decision.targetCycle === assignment.finalCycle && assignment.livePastQuote) counts.carried += 1;
      if (decision.decline) {
        if (await declineQuoteJob(trx, assignment.job, actorId, "Other", "Closed by Phase 18 repair — no lead followed this quote")) {
          counts.declined += 1;
        }
      }
    }

    if (customerPlan.existingLead) {
      await trx.updateTable("leads").set({ cycle: customerPlan.finalCycle, updated_at: new Date() })
        .where("id", "=", leadId).execute();
    }
    await restoreLeadDerive(trx, previousSuspend);
    // One derivation against the final layout: a carried quote now drives the
    // lead; jobs filed into earlier enquiries never do (a job-less current
    // enquiry keeps its manual stage).
    await deriveLeadFromJobs(trx, leadId);
    await sql`select public.refresh_lead_interaction_state(${leadId}::uuid)`.execute(trx);
    applied.push(`${customerPlan.customer.name}: filed quotes/orders into ${customerPlan.existingLead ? customerPlan.existingLead.lead_ref : "a new lead"}; current enquiry ${customerPlan.finalCycle}`);
  }

  const rollupsAfter = await snapshotInteractionRollups(
    trx,
    plan.customers.flatMap((customer) => customer.existingLead ? [customer.existingLead.id] : []),
  );
  const changed = changedInteractionRollups(rollupsBefore, rollupsAfter);
  if (changed.length > 0) {
    throw new Error(`step 4 altered interaction rollups for renumbered leads ${changed.join(", ")}; rolling back`);
  }
  return { counts, applied, skipped, changes: counts.newLeads + counts.renumberedLeads + counts.jobsFiled + counts.declined };
}

// ---------------------------------------------------------------- step 5

const STEP5_CHOICES = ["apply", "reactivate"] as const;
type Step5Choice = (typeof STEP5_CHOICES)[number];

type Step5Lead = {
  id: string;
  lead_ref: string;
  cycle: number;
  funnel_stage: LeadFunnelStage;
  last_outcome: LeadOutcome | null;
  closure_reason: LeadClosureReason | null;
  owner_id: string | null;
  lead_status: Step3Lead["lead_status"];
  is_archived: boolean;
};

type Step5Quote = { job: RepairJob; sentAt: Date | null; valueCents: number; consultant: string; lastEventAt: Date | null };

type Step5Row = {
  rowId: string;
  fingerprint: string;
  lead: Step5Lead;
  /**
   * closed-live-quote: a Lost/NQ lead whose current enquiry still has live
   * quotes (apply declines them; reactivate brings the lead back).
   * out-of-band: any other lead whose stage is outside its job band (apply
   * derives it).
   */
  kind: "closed-live-quote" | "out-of-band";
  jobs: RepairJob[];
  liveQuotes: Step5Quote[];
  /** The job band before any decline (reactivate / out-of-band target). */
  target: LeadFunnelStage;
  drivingDisplayId: string;
  why: string;
  preserveOutcome: boolean;
  ownerName: string;
  closedAt: Date | null;
  quoteNewerThanClosure: boolean;
  recommendation: Step5Choice;
  allowed: readonly Step5Choice[];
};

const ACTIVE_STAGE_INDEX = new Map(FUNNEL_STAGES.map((stage, index) => [stage, index]));

function isBackwardMove(from: LeadFunnelStage, to: LeadFunnelStage): boolean {
  const won = ACTIVE_STAGE_INDEX.get("Won")!;
  const fromIndex = ACTIVE_STAGE_INDEX.get(from) ?? -1;
  const toIndex = ACTIVE_STAGE_INDEX.get(to) ?? -1;
  return fromIndex <= won && toIndex < fromIndex;
}

function bandReason(band: DerivedBand): string {
  if (band.target === "Won") return `its current enquiry has order ${band.driving.display_id}`;
  if (band.target === "Decision Pending") return `its current enquiry has sent quote ${band.driving.display_id}`;
  if (band.target === "Send Quotation") return `its current enquiry has quote ${band.driving.display_id}, not sent yet`;
  return `every quote of its current enquiry is declined (latest ${band.driving.display_id})`;
}

async function planStep5(trx: Trx) {
  const allJobs = await trx.selectFrom("orders")
    .select(repairJobColumns)
    .where("lead_id", "is not", null)
    .execute() as RepairJob[];
  const leadIdsWithJobs = [...new Set(allJobs.map((job) => job.lead_id).filter((id): id is string => id !== null))];
  const empty = { rows: [] as Step5Row[], info: [] as string[], leadCount: 0, golive: [] as GoLiveEntry[], declinedByConsultant: new Map<string, number>(), outOfBand: [] as string[] };
  if (leadIdsWithJobs.length === 0) return empty;
  const leads = await trx.selectFrom("leads")
    .select(["id", "lead_ref", "cycle", "funnel_stage", "last_outcome", "closure_reason", "owner_id", "lead_status", "is_archived"])
    .where("id", "in", leadIdsWithJobs)
    .where("merged_into_lead_id", "is", null)
    .execute() as Step5Lead[];
  const leadIds = leads.map((lead) => lead.id);
  if (leadIds.length === 0) return empty;
  const [events, stageRows, interactionRows, profiles, closures, quoteFacts] = await Promise.all([
    latestJobEvents(trx, allJobs.map((job) => job.id)),
    sql<{ lead_id: string; last_at: Date | null }>`
      select lead_id, max(changed_at) as last_at from public.lead_stage_events
       where lead_id = any(${leadIds}::uuid[]) group by lead_id
    `.execute(trx).then((result) => result.rows),
    sql<{ lead_id: string; last_at: Date | null }>`
      select lead_id, max(occurred_at) as last_at from public.lead_interactions
       where lead_id = any(${leadIds}::uuid[]) group by lead_id
    `.execute(trx).then((result) => result.rows),
    trx.selectFrom("profiles").select(["id", "full_name"]).execute(),
    // When the lead entered its current Lost / Not Qualified stage.
    sql<{ lead_id: string; closed_at: Date | null }>`
      select l.id as lead_id, max(e.changed_at) as closed_at
        from public.leads l
        join public.lead_stage_events e
          on e.lead_id = l.id and e.to_stage = l.funnel_stage and e.cycle = l.cycle
       where l.id = any(${leadIds}::uuid[])
         and l.funnel_stage in ('Lost', 'Not Qualified')
       group by l.id
    `.execute(trx).then((result) => new Map(result.rows.map((row) => [row.lead_id, row.closed_at ? new Date(row.closed_at) : null]))),
    loadJobQuoteFacts(trx, allJobs.filter((job) => job.stage === "quote").map((job) => job.id)),
  ]);
  const leadLastChange = new Map<string, number>();
  for (const id of leadIds) {
    const stageAt = stageRows.find((row) => row.lead_id === id)?.last_at;
    const interactionAt = interactionRows.find((row) => row.lead_id === id)?.last_at;
    leadLastChange.set(id, Math.max(stageAt ? new Date(stageAt).getTime() : 0, interactionAt ? new Date(interactionAt).getTime() : 0));
  }
  const profileName = new Map(profiles.map((profile) => [profile.id, profile.full_name ?? profile.id]));
  const jobsByLead = new Map<string, RepairJob[]>();
  for (const job of allJobs) {
    if (!job.lead_id) continue;
    jobsByLead.set(job.lead_id, [...(jobsByLead.get(job.lead_id) ?? []), job]);
  }

  const rows: Step5Row[] = [];
  const ownerMoves = new Map<string, number>();
  const declinedByConsultant = new Map<string, number>();
  const golive: GoLiveEntry[] = [];
  const outOfBand: string[] = [];
  for (const lead of leads.sort((a, b) => a.lead_ref.localeCompare(b.lead_ref))) {
    const jobs = (jobsByLead.get(lead.id) ?? []).filter((job) => job.lead_cycle === lead.cycle && !job.is_draft);
    const band = deriveBandForLead(lead.funnel_stage, jobs, events);
    // E-S1: an all-declined enquiry does not lock the lead (a consultant may
    // have moved it on), so it is never "outside its band".
    if (!band || band.unlocked) continue;
    const closed = lead.funnel_stage === "Lost" || lead.funnel_stage === "Not Qualified";
    const hasOrder = jobs.some((job) => job.stage === "order");
    const live = closed && !hasOrder ? jobs.filter((job) => job.stage === "quote") : [];
    if (band.inBand && live.length === 0) continue;

    const owner = lead.owner_id ? profileName.get(lead.owner_id) ?? lead.owner_id : "(unassigned)";
    const closedAt = closed ? closures.get(lead.id) ?? null : null;
    const liveQuotes: Step5Quote[] = live.map((job) => ({
      job,
      sentAt: job.current_status === "quotation_sent" ? quoteFacts.get(job.id)?.sentAt ?? null : null,
      valueCents: quoteFacts.get(job.id)?.totalCents ?? 0,
      consultant: job.consultant_id ? profileName.get(job.consultant_id) ?? job.consultant_id : owner,
      lastEventAt: events.get(job.id)?.created_at ?? null,
    }));
    const quoteNewerThanClosure = Boolean(closedAt) && liveQuotes.some((quote) => quote.lastEventAt && quote.lastEventAt.getTime() > closedAt!.getTime());
    const kind: Step5Row["kind"] = live.length > 0 ? "closed-live-quote" : "out-of-band";
    const recommendation: Step5Choice = kind === "closed-live-quote" && quoteNewerThanClosure ? "reactivate" : "apply";
    const drivingEventAt = jobActivityAt(band.driving, events);
    const preserveOutcome = kind === "out-of-band" && lead.last_outcome !== null && (leadLastChange.get(lead.id) ?? 0) > drivingEventAt;
    const why = bandReason(band);

    // Only real stage moves count: declining a closed lead's quotes leaves
    // the lead where it is.
    const moves = kind === "out-of-band" || recommendation === "reactivate";
    if (moves && lead.funnel_stage !== band.target) ownerMoves.set(owner, (ownerMoves.get(owner) ?? 0) + 1);
    if (kind === "closed-live-quote" && recommendation === "apply") {
      for (const quote of liveQuotes) {
        declinedByConsultant.set(quote.consultant, (declinedByConsultant.get(quote.consultant) ?? 0) + 1);
        golive.push({ consultant: quote.consultant, kind: "auto-declined", text: `${quote.job.display_id} (${fmtMoney(quote.valueCents)}${quote.sentAt ? `, sent ${fmtDate(quote.sentAt)}` : ""}) — ${lead.lead_ref} is ${lead.funnel_stage}${lead.closure_reason ? ` (${lead.closure_reason})` : ""}.` });
      }
    } else if (recommendation === "reactivate") {
      golive.push({ consultant: owner, kind: "due-today", text: `${lead.lead_ref} comes back from ${lead.funnel_stage} to ${band.target}, due today — its quote changed after the lead was closed.` });
    } else if (isBackwardMove(lead.funnel_stage, band.target)) {
      golive.push({ consultant: owner, kind: "backward-move", text: `${lead.lead_ref} moves back from ${lead.funnel_stage} to ${band.target} — ${why}.` });
    }
    if (kind === "out-of-band") {
      outOfBand.push(`${lead.lead_ref} (owner ${owner}): ${lead.funnel_stage}, but ${why} → ${band.target}.`);
    }

    const fingerprint = fingerprintOf({
      lead: [lead.id, lead.cycle, lead.funnel_stage, lead.last_outcome, lead.closure_reason],
      jobs: jobs.map((job) => [
        job.id, job.lead_cycle, job.current_status, job.stage, job.declined_at, job.declined_reason, job.is_draft,
        events.get(job.id)?.created_at ?? null,
      ]),
      liveQuoteIds: live.map((job) => job.id),
      closedAt,
      preserveOutcome,
    });
    rows.push({
      rowId: `S5-${lead.id}`,
      fingerprint,
      lead,
      kind,
      jobs,
      liveQuotes,
      target: band.target,
      drivingDisplayId: band.driving.display_id,
      why,
      preserveOutcome,
      ownerName: owner,
      closedAt,
      quoteNewerThanClosure,
      recommendation,
      allowed: kind === "closed-live-quote" ? STEP5_CHOICES : ["apply"],
    });
  }
  const info = [
    ...[...ownerMoves.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([owner, count]) => `Queue impact — ${owner}: ${count} lead${count === 1 ? "" : "s"} change stage by default (directions are in the decision rows).`),
    ...[...declinedByConsultant.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([consultant, count]) => `Quotes declined by default — ${consultant}: ${count}.`),
    ...outOfBand.map((line) => `Outside its band (not a closed lead with a live quote): ${line}`),
  ];
  return { rows, info, leadCount: leads.length, golive, declinedByConsultant, outOfBand };
}

function describeStep5(row: Step5Row): string {
  const closed = `${row.lead.funnel_stage}${row.lead.closure_reason ? ` (${row.lead.closure_reason})` : ""}, closed ${row.closedAt ? fmtDate(row.closedAt) : "on an unrecorded date"}`;
  if (row.kind === "closed-live-quote") {
    const quotes = row.liveQuotes.map((quote) =>
      `${quote.job.display_id} (${quote.sentAt ? `sent ${fmtDate(quote.sentAt)}` : "not sent"}, ${fmtMoney(quote.valueCents)}, consultant ${quote.consultant}${quote.lastEventAt ? `, last change ${fmtDate(quote.lastEventAt)}` : ""})`,
    ).join("; ");
    const flag = row.quoteNewerThanClosure ? "⚑ quote newer than closure. " : "";
    const apply = `apply — quote${row.liveQuotes.length === 1 ? "" : "s"} ${row.liveQuotes.map((quote) => quote.job.display_id).join(", ")} ${row.liveQuotes.length === 1 ? "is" : "are"} declined; the lead stays ${row.lead.funnel_stage}`;
    const reactivate = `reactivate — the quote${row.liveQuotes.length === 1 ? " stays" : "s stay"} live; the lead moves ${row.lead.funnel_stage} → ${row.target}, due today`;
    const [first, second] = row.recommendation === "reactivate"
      ? [`**${reactivate}**`, apply]
      : [`**${apply}**`, reactivate];
    return `${flag}${row.lead.lead_ref} (owner ${row.ownerName}): ${closed}; live ${quotes}. ${first} / ${second}`;
  }
  const parts = [`${row.lead.lead_ref} (owner ${row.ownerName}): ${row.lead.funnel_stage} → ${row.target} because ${row.why}`];
  if (row.preserveOutcome) parts.push(`keeps its newer outcome ${row.lead.last_outcome ?? "(blank)"}`);
  return `${parts.join("; ")} → **apply**`;
}

async function runStep5(trx: Trx, actorId: string, report: Map<string, ReportRow> | null) {
  const plan = await planStep5(trx);
  const counts = { applied: 0, declinedJobs: 0, reactivated: 0, outcomesPreserved: 0, undecided: 0 };
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const row of plan.rows) {
    const decided = readDecision(report, row.rowId, row.fingerprint, row.recommendation, row.allowed);
    if (decided.kind === "skip") {
      counts.undecided += 1;
      skipped.push(`${row.rowId}: ${decided.reason}`);
      continue;
    }
    if (decided.choice === "reactivate") {
      await deriveLeadFromJobs(trx, row.lead.id);
      await trx.updateTable("leads")
        .set({ next_action_date: sql`(now() at time zone 'Asia/Singapore')::date` as never })
        .where("id", "=", row.lead.id)
        .execute();
      counts.reactivated += 1;
    } else {
      for (const quote of row.liveQuotes) {
        const note = `Closed by Phase 18 repair — lead is ${row.lead.funnel_stage}`;
        if (await declineQuoteJob(trx, quote.job, actorId, row.lead.closure_reason ?? "Other", note)) {
          counts.declinedJobs += 1;
        }
      }
      await deriveLeadFromJobs(trx, row.lead.id);
      if (row.preserveOutcome) {
        await trx.updateTable("leads").set({ last_outcome: row.lead.last_outcome })
          .where("id", "=", row.lead.id).execute();
        counts.outcomesPreserved += 1;
      }
    }
    await sql`select public.refresh_lead_interaction_state(${row.lead.id}::uuid)`.execute(trx);
    counts.applied += 1;
    applied.push(`${decided.choice}: ${row.lead.lead_ref}`);
  }
  return { counts, applied, skipped, changes: counts.applied + counts.declinedJobs };
}

// ---------------------------------------------------------------- step 7

async function planStep7(trx: Trx) {
  // already_copied counts only leads that qualify for a snapshot, so a
  // snapshot row whose lead has no quote fields (written another way) can't
  // push "up to N quote snapshots" below zero.
  const result = await sql<{ quote_rows: number; estimate_backfills: number; already_copied: number }>`
    select
      count(*) filter (where s.has_quote)::int as quote_rows,
      count(*) filter (where s.latest_quote_cents is not null and s.estimated_value_cents is null)::int as estimate_backfills,
      count(*) filter (where s.has_quote and s.copied)::int as already_copied
    from (
      select
        l.latest_quote_cents,
        l.estimated_value_cents,
        (l.latest_quote_cents is not null
          or l.quotation_sent_at is not null
          or l.quotation_breakdown is not null
          or l.latest_quote_note is not null) as has_quote,
        q.lead_id is not null as copied
      from public.leads l
      left join public.lead_legacy_quotes q on q.lead_id = l.id
    ) s
  `.execute(trx);
  return result.rows[0];
}

async function runStep7(trx: Trx) {
  const copied = await sql`
    insert into public.lead_legacy_quotes (
      lead_id, latest_quote_cents, quotation_sent_at, quotation_breakdown, quote_valid_days, latest_quote_note
    )
    select id, latest_quote_cents, quotation_sent_at, quotation_breakdown, quote_valid_days, latest_quote_note
      from public.leads
     where latest_quote_cents is not null
        or quotation_sent_at is not null
        or quotation_breakdown is not null
        or latest_quote_note is not null
    on conflict (lead_id) do nothing
  `.execute(trx);
  const estimates = await sql`
    update public.leads
       set estimated_value_cents = latest_quote_cents
     where estimated_value_cents is null
       and latest_quote_cents is not null
  `.execute(trx);
  return {
    counts: {
      copied: Number(copied.numAffectedRows ?? 0),
      estimateBackfills: Number(estimates.numAffectedRows ?? 0),
    },
    changes: Number(copied.numAffectedRows ?? 0) + Number(estimates.numAffectedRows ?? 0),
    applied: [] as string[],
    skipped: [] as string[],
  };
}

// ---------------------------------------------------------------- driver

async function confirm(summary: string) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${summary}\nType YES to apply: `);
    if (answer.trim() !== "YES") throw new Error("Execution cancelled");
  } finally {
    rl.close();
  }
}

async function lockTables(trx: Trx, step: Step) {
  await sql`set local lock_timeout = '15s'`.execute(trx);
  if (step === 6) {
    // 18C: payments before orders, in one statement; the ledger is read only.
    await sql`lock table public.order_payments, public.orders, public.order_status_events in share row exclusive mode`.execute(trx);
    await sql`lock table public.order_invoice_ledger in share mode`.execute(trx);
    return;
  }
  // Orders before leads, as the app does; writers wait for the repair.
  await sql`lock table public.orders, public.appointments, public.leads, public.customers in share row exclusive mode`.execute(trx);
  await sql`lock table public.customer_zoho_links, public.order_quotations, public.order_invoice_ledger in share mode`.execute(trx);
  if (step >= 3) {
    await sql`lock table public.lead_stage_events, public.lead_interactions, public.appointment_events, public.lead_import_baselines, public.order_status_events in share row exclusive mode`.execute(trx);
    await sql`lock table public.lead_legacy_quotes in share row exclusive mode`.execute(trx);
  }
}

async function main() {
  const args = parseArgs();
  const pooled = makeDb(args.dbUrl, args.local);
  try {
    // One reserved connection for every begin … commit/rollback below, so no
    // statement can run outside the repair transaction.
    await pooled.connection().execute((db) => run(db, args));
  } finally {
    await pooled.destroy();
  }
}

async function run(db: Kysely<DB>, args: ReturnType<typeof parseArgs>) {
  const actor = await firstActiveAdmin(db);
  console.log(`Database: ${args.local ? "LOCAL" : "PRODUCTION"} (${new URL(args.dbUrl).hostname})`);
  console.log(`Repair actor: ${actor.full_name ?? "(no name)"} ${actor.id}`);
  console.log(`Report: ${reportFile(args.reportDir, args.step)}`);

  if (args.mode === "dry") {
    // Read-only snapshot transaction; nothing is written to the database.
    await sql`begin isolation level repeatable read read only`.execute(db);
    try {
      const trx = db as unknown as Trx;
      if (args.step === 1) {
        const plan = await planStep1(trx);
        const sweepTotal = plan.sweep.orders + plan.sweep.appointments + plan.sweep.leads;
        const changes = sweepTotal + plan.keyBackfills.length + plan.rows.length;
        const file = await writeReport(args.reportDir, 1, [
          `Generated ${new Date().toISOString()} against ${args.local ? "the LOCAL cluster" : "PRODUCTION"}`,
          `Planned changes: ${changes}`,
          `Rows still pointing at a merged customer (swept by rule): ${sweepTotal} (orders ${plan.sweep.orders}, appointments ${plan.sweep.appointments}, leads ${plan.sweep.leads})`,
          `mobile_key backfills (by rule): ${plan.keyBackfills.length}`,
          `Duplicate mobile groups: ${plan.groups}; decision rows: ${plan.rows.length} (${plan.rows.filter((row) => row.recommendation === "merge").length} merge, ${plan.rows.filter((row) => row.recommendation === "keep-separate").length} keep separate)`,
        ], plan.rows.map((row) => ({
          rowId: row.rowId,
          decision: `auto:${row.recommendation}`,
          fingerprint: row.fingerprint,
          description: describeStep1(row),
        })), [], "merge / keep-separate");
        console.log(`Dry run: ${changes} planned changes (${sweepTotal} sweep, ${plan.keyBackfills.length} key backfills, ${plan.rows.length} decision rows). Report: ${file}`);
      } else if (args.step === 2) {
        const inputs = await loadStep2Inputs(trx);
        const plan = planStep2(inputs, null);
        const changes = plan.actions.length;
        const file = await writeReport(args.reportDir, 2, [
          `Generated ${new Date().toISOString()} against ${args.local ? "the LOCAL cluster" : "PRODUCTION"}`,
          `Planned changes: ${changes}`,
          `Leads without a customer: ${plan.leadCount}`,
          `Planned: ${plan.actions.filter((a) => a.type === "link").length} lead links, ${plan.actions.filter((a) => a.type === "create").length} new customers, ${plan.actions.filter((a) => a.type === "fill-telegram").length} Telegram fills, ${plan.actions.filter((a) => a.type === "fill-mobile").length} mobile fills`,
          ...(plan.pendingKeyBackfill > 0 ? [`WARNING: ${plan.pendingKeyBackfill} customers still need step 1's mobile_key backfill — execute step 1 first`] : []),
          "Leads not listed below are applied by the step-2 rule.",
        ], plan.rows.map((row) => ({
          rowId: row.rowId,
          decision: `auto:${row.recommendation}`,
          fingerprint: row.fingerprint,
          description: `${row.description} (choices: ${row.choices})`,
        })), plan.info, "new-customer / link / skip");
        console.log(`Dry run: ${changes} planned changes for ${plan.leadCount} leads without a customer; ${plan.rows.length} decision rows, ${plan.info.length} information rows. Report: ${file}`);
      } else if (args.step === 3) {
        const plan = await planStep3(trx);
        const executable = plan.rows.filter((row) => row.recommendation === "merge").length;
        const file = await writeReport(args.reportDir, 3, [
          `Generated ${new Date().toISOString()} against ${args.local ? "the LOCAL cluster" : "PRODUCTION"}`,
          `Shared-customer lead groups: ${plan.groupCount}; executable merge groups: ${executable}; manual groups: ${plan.rows.length - executable}`,
        ], plan.rows.map((row) => ({
          rowId: row.rowId,
          decision: row.recommendation === "manual" ? "manual" : "auto:merge",
          fingerprint: row.fingerprint,
          description: describeStep3(row),
        })), plan.info, "merge / skip (manual rows are never executed)");
        const note = await writeGoLiveNote(args.reportDir, 3, plan.golive);
        console.log(`Dry run: ${executable} merge groups (${plan.rows.length - executable} manual). Report: ${file}. Go-live note: ${note}`);
      } else if (args.step === 4) {
        const plan = await planStep4(trx);
        const newLeads = plan.customers.filter((customer) => customer.newLead).length;
        const file = await writeReport(args.reportDir, 4, [
          `Generated ${new Date().toISOString()} against ${args.local ? "the LOCAL cluster" : "PRODUCTION"}`,
          `Quotes/orders without a lead: ${plan.jobCount}; customers: ${plan.customers.length}; new leads: ${newLeads}`,
          `Live quotes that would be filed under an earlier enquiry: ${plan.rows.length} (${plan.rows.filter((row) => row.recommendation === "carry").length} carry, ${plan.rows.filter((row) => row.recommendation === "decline").length} decline by default)`,
          "Default: carry when the customer's lead is open and the quote was created during its current enquiry or in the last 60 days; decline otherwise.",
        ], plan.rows.map((row) => ({
          rowId: row.rowId,
          decision: `auto:${row.recommendation}`,
          fingerprint: row.fingerprint,
          description: describeStep4(row),
        })), plan.info, "decline / carry");
        const note = await writeGoLiveNote(args.reportDir, 4, plan.golive);
        console.log(`Dry run: ${plan.jobCount} quotes/orders without a lead across ${plan.customers.length} customers; ${newLeads} new leads, ${plan.rows.length} decline/carry decisions. Report: ${file}. Go-live note: ${note}`);
      } else if (args.step === 5) {
        const plan = await planStep5(trx);
        const file = await writeReport(args.reportDir, 5, [
          `Generated ${new Date().toISOString()} against ${args.local ? "the LOCAL cluster" : "PRODUCTION"}`,
          `Unmerged leads with quotes/orders inspected: ${plan.leadCount}; rows: ${plan.rows.length}`,
          `Closed leads with a live quote: ${plan.rows.filter((row) => row.kind === "closed-live-quote").length} (${plan.rows.filter((row) => row.recommendation === "reactivate").length} flagged "quote newer than closure", default reactivate); other leads outside their band: ${plan.outOfBand.length}`,
          `Quotes declined by default: ${[...plan.declinedByConsultant.values()].reduce((sum, count) => sum + count, 0)}${plan.declinedByConsultant.size ? ` (${[...plan.declinedByConsultant.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([consultant, count]) => `${consultant} ${count}`).join(", ")})` : ""}`,
          "Closed-lead rows: apply = decline the live quotes, the lead stays closed; reactivate = keep the quotes live, the lead moves into their stage and is due today. Other rows: apply = move the lead into its quote/order stage.",
          "Rows already inside their band with no live quote on a closed lead are not listed, so a re-run after execute is empty.",
        ], plan.rows.map((row) => ({
          rowId: row.rowId,
          decision: `auto:${row.recommendation}`,
          fingerprint: row.fingerprint,
          description: describeStep5(row),
        })), plan.info, "apply / reactivate (reactivate only on closed-lead rows)");
        const note = await writeGoLiveNote(args.reportDir, 5, plan.golive);
        for (const line of plan.outOfBand) console.log(`Outside its band (not a closed lead with a live quote): ${line}`);
        console.log(`Dry run: ${plan.rows.length} rows (${plan.rows.filter((row) => row.kind === "closed-live-quote").length} closed leads with a live quote, ${plan.outOfBand.length} other leads outside their band). Report: ${file}. Go-live note: ${note}`);
      } else if (args.step === 6) {
        const plan = await planStep6(trx);
        const file = await writeReport(args.reportDir, 6, [
          ...plan.header,
          `Generated ${new Date().toISOString()} against ${args.local ? "the LOCAL cluster" : "PRODUCTION"}`,
        ], plan.rows.map((row) => ({
          rowId: row.rowId,
          decision: `auto:${row.recommendation}`,
          fingerprint: row.fingerprint,
          description: row.description,
        })), plan.info, "leave-outstanding / settle");
        for (const line of plan.header) console.log(line);
        console.log(`Dry run: ${plan.changes} planned changes (${plan.inserts.length} payment rows by rule), ${plan.rows.length} decision rows, ${plan.info.length} information rows. Report: ${file}`);
      } else {
        const plan = await planStep7(trx);
        const file = await writeReport(args.reportDir, 7, [
          `Generated ${new Date().toISOString()} against ${args.local ? "the LOCAL cluster" : "PRODUCTION"}`,
          `Leads with quote fields to preserve: ${plan.quote_rows}; already copied: ${plan.already_copied}`,
          `estimated_value_cents backfills: ${plan.estimate_backfills}`,
          "quote_valid_days alone does not qualify a lead for the quote snapshot; it has a non-null default on every lead.",
        ], [], [
          `Quote snapshots are inserted with ON CONFLICT DO NOTHING; existing snapshots are never overwritten.`,
        ], "rule-only; no decision rows");
        console.log(`Dry run: up to ${plan.quote_rows - plan.already_copied} quote snapshots and ${plan.estimate_backfills} estimate backfills. Report: ${file}`);
      }
    } finally {
      await sql`rollback`.execute(db);
    }
    return;
  }

  const report = await readReport(args.reportDir, args.step);
  const tally = { apply: 0, undecided: 0 } as Record<string, number>;
  for (const row of report.values()) {
    const choice = decisionOf(row.decision);
    if (!choice) tally.undecided += 1;
    else tally[choice] = (tally[choice] ?? 0) + 1;
  }
  const summary = Object.entries(tally).filter(([key, value]) => key !== "apply" && (value > 0 || key === "undecided"))
    .map(([key, value]) => `${value} ${key.replace(/-/g, " ")}`).join(", ");
  console.log(`Report decisions: ${summary || "none"}`);
  if (args.mode === "execute" && !args.yes) {
    await confirm(`About to apply step ${args.step} to ${args.local ? "the LOCAL cluster" : "PRODUCTION"} (${summary || "rule-only changes"}).`);
  }

  await sql`begin`.execute(db);
  let committed = false;
  try {
    const trx = db as unknown as Trx;
    await lockTables(trx, args.step);
    await setRepairContext(trx, actor.id);
    let outcome: unknown;
    if (args.step === 1) {
      outcome = await runStep1(trx, actor.id, report);
    } else if (args.step === 2) {
      const inputs = await loadStep2Inputs(trx);
      const plan = planStep2(inputs, report);
      if (plan.pendingKeyBackfill > 0) {
        throw new Error(`${plan.pendingKeyBackfill} customers still need step 1's mobile_key backfill; execute step 1 first`);
      }
      const counts = await applyStep2(trx, plan.actions);
      outcome = { counts, changes: plan.actions.length, skipped: plan.skipped };
    } else if (args.step === 3) {
      outcome = await runStep3(trx, actor.id, report);
    } else if (args.step === 4) {
      outcome = await runStep4(trx, actor.id, report);
    } else if (args.step === 5) {
      outcome = await runStep5(trx, actor.id, report);
    } else if (args.step === 6) {
      outcome = await runStep6(trx, actor.id, (id, fingerprint, defaultChoice, allowed) =>
        readDecision(report, id, fingerprint, defaultChoice, allowed));
    } else {
      outcome = await runStep7(trx);
    }
    await clearRepairContext(trx);
    await sql`set constraints all immediate`.execute(trx);
    const checks = args.step === 6 ? await postChecks18C(trx) : args.step >= 3 ? await postChecks18B(trx) : await postChecks(trx);
    console.log(`${args.mode === "rehearse" ? "Rehearsal" : "Execute"} outcome:`, JSON.stringify(outcome, null, 2));
    const clean = printPostChecks(checks, args.step);
    // Step 2 must leave every invariant clean (the enforce step relies on
    // it): otherwise roll back and fail, never commit a half-repaired state.
    if (args.step === 2 && !clean) {
      throw new Error("Step 2 post-checks are not clean; rolled back (nothing was written). Fix the listed rows and re-run.");
    }
    if (args.step === 6 && !clean) {
      throw new Error("Step 6 post-checks are not clean; rolled back (nothing was written). Fix the listed orders and re-run.");
    }
    if (args.mode === "execute") {
      await sql`commit`.execute(db);
      committed = true;
      console.log("Committed.");
    } else {
      console.log("Rehearsal complete; rolling back (nothing was written).");
    }
  } finally {
    if (!committed) await sql`rollback`.execute(db);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
