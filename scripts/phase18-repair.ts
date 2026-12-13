// Phase 18A data repair (steps 1 and 2). Operator tool, never imported by the app.
//
//   npm run phase18:repair -- --step 1                 # dry run: read-only, writes the report
//   npm run phase18:repair -- --step 1 --rehearse      # applies the report in ONE transaction, always rolls back
//   npm run phase18:repair -- --step 1 --execute       # applies the report's decisions (asks first)
//   npm run phase18:repair -- --step 1 --execute --yes # unattended
//   ... --db-url postgresql://jason@127.0.0.1:55439/drapeworks_priority_local   (local cluster)
//   ... --report-dir <dir>                             (default below)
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
// Every run is idempotent: after execute, the dry run reports 0 changes.
// Execute reads the decision cells back: a listed row that is missing from the
// report, whose fingerprint changed since the dry run, or whose cell is not a
// known decision, is skipped as undecided.

import "dotenv/config";

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { Pool } from "pg";

import { lockIdentityKeys } from "../src/lib/customers/identity";
import { mobileKey, normalizeTelegramChatId, PLACEHOLDER_MOBILE_KEYS, samePerson } from "../src/lib/customers/identity-key";
import { executeMerge, planMerge, resetCustomerRepairContext } from "../src/lib/customers/merge";
import type { DB } from "../src/lib/db/schema";

type Step = 1 | 2;
type Mode = "dry" | "rehearse" | "execute";
type Trx = Transaction<DB>;

// ---------------------------------------------------------------- arguments

function parseArgs() {
  const args = process.argv.slice(2);
  const valueOf = (flag: string) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const stepRaw = valueOf("--step");
  if (stepRaw !== "1" && stepRaw !== "2") throw new Error("Pass --step 1 or --step 2");
  const execute = args.includes("--execute");
  const rehearse = args.includes("--rehearse");
  if (execute && rehearse) throw new Error("Choose either --execute or --rehearse, not both");
  const dbUrl = valueOf("--db-url") ?? process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is not set; pass --db-url");
  const local = isLocalUrl(dbUrl);
  const reportDir = valueOf("--report-dir")
    ?? path.join(os.homedir(), "drapeworks-private", "phase18", ...(local ? ["local"] : []));
  if (path.resolve(reportDir).startsWith(path.resolve(process.cwd()))) {
    throw new Error("The report contains names and must live outside the repository");
  }
  return {
    step: Number(stepRaw) as Step,
    mode: (execute ? "execute" : rehearse ? "rehearse" : "dry") as Mode,
    yes: args.includes("--yes"),
    dbUrl,
    local,
    reportDir,
  };
}

function isLocalUrl(connectionString: string): boolean {
  try {
    const host = new URL(connectionString).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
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

async function lockTables(trx: Trx) {
  await sql`set local lock_timeout = '15s'`.execute(trx);
  // Orders before leads, as the app does; writers wait for the repair.
  await sql`lock table public.orders, public.appointments, public.leads, public.customers in share row exclusive mode`.execute(trx);
  await sql`lock table public.customer_zoho_links, public.order_quotations, public.order_invoice_ledger in share mode`.execute(trx);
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
      } else {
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
    await lockTables(trx);
    await setRepairContext(trx, actor.id);
    let outcome: unknown;
    if (args.step === 1) {
      outcome = await runStep1(trx, actor.id, report);
    } else {
      const inputs = await loadStep2Inputs(trx);
      const plan = planStep2(inputs, report);
      if (plan.pendingKeyBackfill > 0) {
        throw new Error(`${plan.pendingKeyBackfill} customers still need step 1's mobile_key backfill; execute step 1 first`);
      }
      const counts = await applyStep2(trx, plan.actions);
      outcome = { counts, changes: plan.actions.length, skipped: plan.skipped };
    }
    await sql`select set_config('app.customer_repair_actor', '', true)`.execute(trx);
    await sql`set constraints all immediate`.execute(trx);
    const checks = await postChecks(trx);
    console.log(`${args.mode === "rehearse" ? "Rehearsal" : "Execute"} outcome:`, JSON.stringify(outcome, null, 2));
    const clean = printPostChecks(checks, args.step);
    // Step 2 must leave every invariant clean (the enforce step relies on
    // it): otherwise roll back and fail, never commit a half-repaired state.
    if (args.step === 2 && !clean) {
      throw new Error("Step 2 post-checks are not clean; rolled back (nothing was written). Fix the listed rows and re-run.");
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
