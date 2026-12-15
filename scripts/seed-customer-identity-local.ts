// Local-only Phase 18A QA fixture (disposable cluster 127.0.0.1:55439 only).
// Run order on a fresh cluster:
//   1. node --import tsx scripts/bootstrap-local-supabase-stubs.ts postgresql://jason@127.0.0.1:55439/drapeworks_priority_local
//   2. DATABASE_URL=postgresql://jason@127.0.0.1:55439/drapeworks_priority_local node --import tsx scripts/setup-priority-local.ts
//   3. node --import tsx scripts/seed-local-admin.ts postgresql://jason@127.0.0.1:55439/drapeworks_priority_local
//   4. DATABASE_URL=postgresql://jason@127.0.0.1:55439/drapeworks_priority_local node --import tsx scripts/seed-customer-identity-local.ts
//   5. Repair, like production (customers are seeded WITHOUT mobile_key, i.e.
//      the pre-repair state):
//        npm run phase18:repair -- --step 1 --db-url <url>            (dry run, report)
//        npm run phase18:repair -- --step 1 --execute --yes --db-url <url>
// Idempotent (fixed ids, on conflict do nothing). Every person, mobile,
// Telegram id, Zoho id and reference below is synthetic; names deliberately
// share no words across fixtures so the same-person rule is exercised.
//
// Scenarios: past customer with a deposited job (Corvin Ashdale), Telegram-only
// lead (Talia Brennick), open-lead customer (Odessa Marlowe), closed-lead
// customer (Quentin Harrow), A-Z refusal (Zora Pellinger is Zoho-linked to
// zoho-qa-alpha; Bram Kestrel is not linked but his job's quotation references
// zoho-qa-beta), an admin-mergeable pair each with a lead, an appointment and a
// job, one job locked at po_ready (Ines Calloway / Ines Calloway-Reyes), a
// duplicate-mobile group (Alexis Thorne + Alexis T. = same person, Riley
// Vantrel = different name) and a placeholder 91234567 pair.
//
// Phase 18D: a lead carries no identity of its own (name, mobile and Telegram
// id live on its customer), and every lead has a customer. The customer-less
// repair-step-2 leads (link, new, name mismatch, Telegram, unreadable) were
// removed with step 2 itself: the lead columns it matched on are retired.
import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("Pass the isolated local DATABASE_URL explicitly");
const url = new URL(connectionString);
if (url.hostname !== "127.0.0.1" || url.port !== "55439" || url.pathname !== "/drapeworks_priority_local") {
  throw new Error("Refusing non-test destination");
}

const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString, ssl: false, max: 1 }) }) });
const CONSULTANT = "00000000-0000-4000-8000-000000180001";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

type CustomerSeed = {
  key: number;
  name: string;
  mobile: string | null;
  telegram?: string | null;
};

type LeadSeed = {
  key: number;
  ref: string;
  customerKey: number;
  /** Telegram-sourced lead; the chat id itself is on the customer. */
  telegram?: boolean;
  stage?: string;
  status?: string;
};

async function insertCustomer(customer: CustomerSeed) {
  // mobile_key stays NULL: production customers have no key until repair
  // step 1 backfills it, and the fixture mirrors that pre-repair state.
  await sql`
    insert into public.customers(id,name,mobile,telegram_chat_id,created_by)
    values (${id(customer.key)},${customer.name},${customer.mobile},${customer.telegram ?? null},${CONSULTANT})
    on conflict (id) do nothing
  `.execute(db);
}

const LEAD_STATUS: Record<string, string> = { Won: "Closed – Won", Lost: "Closed – Lost" };

async function insertLead(lead: LeadSeed) {
  const status = LEAD_STATUS[lead.status ?? ""] ?? lead.status ?? "Active";
  await sql`
    insert into public.leads(id,lead_ref,contact_channel,owner_id,lead_status,funnel_stage,closure_reason,customer_id,first_initiated_at)
    values (
      ${id(lead.key)},${lead.ref},${lead.telegram ? "Telegram" : "Other"},
      ${CONSULTANT},${status}::lead_status,${lead.stage ?? "Qualify Lead"},${lead.stage === "Lost" ? "Other" : null},${id(lead.customerKey)},now()
    )
    on conflict (lead_ref) do nothing
  `.execute(db);
}

async function insertAppointment(key: number, leadKey: number, customerKey: number) {
  await sql`
    insert into public.appointments(id,lead_id,customer_id,scheduled_at,duration_mins,development,address,status,created_by)
    values (${id(key)},${id(leadKey)},${id(customerKey)},now() + interval '7 days',90,'QA Synthetic Estate','1 Synthetic Way','scheduled',${CONSULTANT})
    on conflict (id) do nothing
  `.execute(db);
}

async function insertOrder(key: number, seq: number, customerKey: number, leadKey: number | null, status: string, appointmentKey: number | null = null) {
  await sql`
    insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,appointment_id,current_status,price_quoted_cents,deposit_cents,development,site_address)
    values (
      ${id(key)},${`QA18-${seq}`},2098,${seq},${id(customerKey)},${CONSULTANT},${leadKey ? id(leadKey) : null},${appointmentKey ? id(appointmentKey) : null},
      ${status},240000,${status === "order_recorded" || status === "quotation_sent" ? 0 : 50000},'QA Synthetic Estate','1 Synthetic Way'
    )
    on conflict (id) do nothing
  `.execute(db);
}

async function insertZohoLink(customerKey: number, contact: string) {
  await sql`
    insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by)
    values (${id(customerKey)},${contact},${CONSULTANT})
    on conflict (customer_id) do nothing
  `.execute(db);
}

async function insertQuotation(key: number, orderKey: number, contact: string, quoteKey: string) {
  await sql`
    insert into public.order_quotations(id,order_id,crm_quote_key,issue_date,quoted_total_cents,revision,created_by,updated_by,zoho_contact_id)
    values (${id(key)},${id(orderKey)},${quoteKey},now(),240000,1,${CONSULTANT},${CONSULTANT},${contact})
    on conflict (id) do nothing
  `.execute(db);
}

async function main() {
  await sql`insert into auth.users(id,email) values (${CONSULTANT},'qa18-consultant@example.test') on conflict (id) do nothing`.execute(db);
  await sql`update public.profiles set full_name='QA Identity Consultant', role='consultant', is_active=true where id=${CONSULTANT}`.execute(db);

  const customers: CustomerSeed[] = [
    // Acceptance fixtures: past customer, Telegram-only, open lead, closed lead.
    { key: 0x180101, name: "Corvin Ashdale", mobile: "+65 8111 0001" },
    { key: 0x180102, name: "Talia Brennick", mobile: null, telegram: "918273645" },
    { key: 0x180103, name: "Odessa Marlowe", mobile: "81110003" },
    { key: 0x180104, name: "Quentin Harrow", mobile: "81110004" },

    // A-Z refusal: Zora is Zoho-linked; Bram is not, but his job's quotation
    // references a different Zoho contact.
    { key: 0x180105, name: "Zora Pellinger", mobile: "81110005" },
    { key: 0x180106, name: "Bram Kestrel", mobile: "81110006" },

    // An admin-mergeable pair: each side has a lead, an appointment and a job.
    { key: 0x180107, name: "Ines Calloway", mobile: "81110007" },
    { key: 0x180108, name: "Ines Calloway-Reyes", mobile: "81110008" },

    // Repair duplicate-mobile group: two same-person rows plus an unrelated name.
    { key: 0x180109, name: "Alexis Thorne", mobile: "82220001" },
    { key: 0x18010a, name: "Alexis T.", mobile: "+65 8222 0001" },
    { key: 0x18010b, name: "Riley Vantrel", mobile: "8222-0001" },

    // Placeholder pair: 91234567 must never produce an identity match.
    { key: 0x18010c, name: "Nadia Penhallow", mobile: "91234567" },
    { key: 0x18010d, name: "Oscar Grieve", mobile: "91234567" },
  ];
  for (const customer of customers) await insertCustomer(customer);

  const leads: LeadSeed[] = [
    { key: 0x180201, ref: "QA18-PAST", customerKey: 0x180101, stage: "Won", status: "Won" },
    { key: 0x180202, ref: "QA18-TELEGRAM", customerKey: 0x180102, telegram: true, stage: "Qualify Lead" },
    { key: 0x180203, ref: "QA18-OPEN", customerKey: 0x180103, stage: "Qualify Lead" },
    { key: 0x180204, ref: "QA18-CLOSED", customerKey: 0x180104, stage: "Lost", status: "Lost" },
    { key: 0x180205, ref: "QA18-ZOHO-A", customerKey: 0x180105, stage: "Won", status: "Won" },
    { key: 0x180206, ref: "QA18-ZOHO-B", customerKey: 0x180106, stage: "Won", status: "Won" },
    { key: 0x180207, ref: "QA18-MERGE-1", customerKey: 0x180107, stage: "Attend Appointment" },
    { key: 0x180208, ref: "QA18-MERGE-2", customerKey: 0x180108, stage: "Attend Appointment" },
    { key: 0x180209, ref: "QA18-DUP-A", customerKey: 0x180109 },
    { key: 0x18020a, ref: "QA18-DUP-B", customerKey: 0x18010a, stage: "Lost", status: "Lost" },
    { key: 0x18020b, ref: "QA18-DUP-C", customerKey: 0x18010b },
    { key: 0x18020c, ref: "QA18-PLACEHOLDER-1", customerKey: 0x18010c },
    { key: 0x18020d, ref: "QA18-PLACEHOLDER-2", customerKey: 0x18010d },
  ];
  for (const lead of leads) await insertLead(lead);

  await insertAppointment(0x180301, 0x180207, 0x180107);
  await insertAppointment(0x180302, 0x180208, 0x180108);

  // Deposited past-customer job, the two Zoho jobs, and one job on each merge side.
  await insertOrder(0x180401, 1, 0x180101, 0x180201, "deposit_received");
  await insertOrder(0x180402, 2, 0x180105, 0x180205, "deposit_received");
  await insertOrder(0x180403, 3, 0x180106, 0x180206, "deposit_received");
  await insertOrder(0x180404, 4, 0x180107, 0x180207, "order_recorded", 0x180301);
  // The second merge side is intentionally locked at po_ready so QA proves the
  // customer-repair actor can repoint locked manufacturing rows and nothing else.
  await insertOrder(0x180405, 5, 0x180108, 0x180208, "po_ready", 0x180302);

  await insertZohoLink(0x180105, "zoho-qa-alpha");
  await insertQuotation(0x180501, 0x180402, "zoho-qa-alpha", "QA18-Q-ALPHA");
  await insertQuotation(0x180502, 0x180403, "zoho-qa-beta", "QA18-Q-BETA");

  console.log("Phase 18A synthetic customer-identity fixture ready (idempotent inserts; existing rows preserved).");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
}).finally(() => db.destroy());
