// Synthetic Phase 18B browser-QA fixtures for the disposable local cluster.
// Runs after setup-priority-local.ts (and normally seed-local-admin.ts). Every
// name, number and chat id below is invented for the fixture; never copy real
// customer data into this file.

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import { mobileKey } from "../src/lib/customers/identity-key";

const ACTOR = "00000000-0000-4000-8000-000000000099";

const C = {
  won: "00000000-0000-4000-8000-00000018c101",
  lost: "00000000-0000-4000-8000-00000018c102",
  live: "00000000-0000-4000-8000-00000018c103",
  unresponsive: "00000000-0000-4000-8000-00000018c104",
  leadless: "00000000-0000-4000-8000-00000018c105",
  telegram: "00000000-0000-4000-8000-00000018c106",
} as const;
const L = {
  won: "00000000-0000-4000-8000-00000018c201",
  lost: "00000000-0000-4000-8000-00000018c202",
  live: "00000000-0000-4000-8000-00000018c203",
  unresponsive: "00000000-0000-4000-8000-00000018c204",
  telegram: "00000000-0000-4000-8000-00000018c205",
} as const;
const O = {
  won: "00000000-0000-4000-8000-00000018c301",
  lost: "00000000-0000-4000-8000-00000018c302",
  liveQuote: "00000000-0000-4000-8000-00000018c303",
  meshDraft: "00000000-0000-4000-8000-00000018c304",
  leadlessA: "00000000-0000-4000-8000-00000018c305",
  leadlessB: "00000000-0000-4000-8000-00000018c306",
} as const;
const Q = {
  won: "00000000-0000-4000-8000-00000018c401",
  live: "00000000-0000-4000-8000-00000018c402",
  meshDraft: "00000000-0000-4000-8000-00000018c403",
} as const;
const MESH_ROOM = "00000000-0000-4000-8000-00000018c501";
const MESH_PANEL = "00000000-0000-4000-8000-00000018c502";

function guardedUrl(): string {
  const raw = process.argv[2] ?? process.env.DATABASE_URL ?? "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Pass the local cluster URL as argv[2] or DATABASE_URL");
  }
  const ok = (url.protocol === "postgresql:" || url.protocol === "postgres:")
    && url.hostname === "127.0.0.1"
    && url.port === "55439"
    && url.pathname === "/drapeworks_priority_local";
  if (!ok) throw new Error("Refusing to run: target must be postgresql://127.0.0.1:55439/drapeworks_priority_local");
  return raw;
}

async function exists(db: Kysely<unknown>, table: string, id: string) {
  const row = await sql<{ present: boolean }>`
    select exists(select 1 from ${sql.table(`public.${table}`)} where id = ${id}::uuid) as present
  `.execute(db);
  return Boolean(row.rows[0]?.present);
}

// Run 4: the fixtures carry the same identity key the app derives, so local
// identity matching (search, Link, entry routing) finds them. A fixture seeded
// earlier without a key gets one; a key someone set since is left alone.
async function insertCustomer(db: Kysely<unknown>, id: string, name: string, mobile: string | null, telegram: string | null) {
  const key = mobileKey(mobile);
  await sql`
    insert into public.customers(id,name,mobile,mobile_key,telegram_chat_id,created_by)
    values (${id}::uuid,${name},${mobile},${key},${telegram},${ACTOR}::uuid)
    on conflict (id) do update set mobile_key = excluded.mobile_key
      where public.customers.mobile_key is null and public.customers.mobile = excluded.mobile
  `.execute(db);
}

async function insertLead(
  db: Kysely<unknown>,
  id: string,
  ref: string,
  name: string,
  customerId: string,
  channel: "Other" | "Telegram" | "WhatsApp",
  mobile: string | null,
  telegram: string | null,
) {
  await sql`
    insert into public.leads(id,lead_ref,contact_channel,name,mobile,telegram_chat_id,lead_status,funnel_stage,customer_id,owner_id,assigned_consultant_id,first_initiated_at)
    values (${id}::uuid,${ref},${channel},${name},${mobile},${telegram},'Active','Qualify Lead',${customerId}::uuid,${ACTOR}::uuid,${ACTOR}::uuid,now() - interval '20 days')
    on conflict (id) do nothing
  `.execute(db);
}

async function insertOrder(
  db: Kysely<unknown>,
  values: {
    id: string;
    seq: number;
    customer: string;
    lead: string | null;
    productLine?: "curtain" | "mesh";
    price: number;
    deposit?: number;
    draft?: boolean;
  },
) {
  // display_id/seq placeholders — orders_assign_display_id allocates the real
  // DW number on insert. Fixtures stay recognizable through lead_ref and names.
  await sql`
    insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,current_status,price_quoted_cents,deposit_cents,development,site_address,product_line,is_draft)
    values (${values.id}::uuid,'',2098,${values.seq},${values.customer}::uuid,${ACTOR}::uuid,${values.lead}::uuid,'order_recorded',${values.price},${values.deposit ?? 0},'Cycle Fixture Estate','1 Cycle Fixture Way',${values.productLine ?? "curtain"},${values.draft ?? false})
    on conflict (id) do nothing
  `.execute(db);
}

async function statusEvent(db: Kysely<unknown>, orderId: string, status: string, note: string) {
  await sql`
    insert into public.order_status_events(order_id,status,note,created_by)
    values (${orderId}::uuid,${status},${note},${ACTOR}::uuid)
  `.execute(db);
}

async function insertQuotation(
  db: Kysely<unknown>,
  values: { id: string; order: string; key: string; total: number; sent: boolean; revision?: number },
) {
  await sql`
    insert into public.order_quotations(
      id,order_id,revision,crm_quote_key,status,issue_date,expiry_date,lines,quoted_total_cents,
      customer_message,zoho_estimate_id,zoho_estimate_number,pdf_storage_path,pdf_sha256,
      sent_at,sent_by,sent_channel,created_by,updated_by
    ) values (
      ${values.id}::uuid,${values.order}::uuid,${values.revision ?? 1},${values.key},
      ${values.sent ? "sent" : "local_draft"}::public.quotation_status,
      current_date - 2, current_date + 12,
      ${JSON.stringify([{ description: "Fixture curtain package", quantity: 1, unit_price_cents: values.total, total_cents: values.total }])}::jsonb,
      ${values.total},'Synthetic fixture quotation',
      case when ${values.sent} then ${`fixture-estimate-${values.key}`} else null end,
      case when ${values.sent} then ${`EST-FIXTURE-${values.key}`} else null end,
      case when ${values.sent} then ${`fixture/${values.key}.pdf`} else null end,
      case when ${values.sent} then repeat('0', 64) else null end,
      case when ${values.sent} then now() - interval '2 days' else null end,
      case when ${values.sent} then ${ACTOR}::uuid else null end,
      case when ${values.sent} then 'WhatsApp' else null end,
      ${ACTOR}::uuid,${ACTOR}::uuid
    )
    on conflict (id) do nothing
  `.execute(db);
}

async function main() {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: guardedUrl(), max: 1, ssl: false }) }),
  });
  try {
    for (const [id, name, mobile, telegram] of [
      [C.won, "Cycle Fixture Won", "00000001", null],
      [C.lost, "Cycle Fixture Lost", "00000002", null],
      [C.live, "Cycle Fixture Live Quote", "00000003", null],
      [C.unresponsive, "Cycle Fixture Unresponsive", "00000004", null],
      [C.leadless, "Cycle Fixture Leadless Jobs", "00000005", null],
      [C.telegram, "Cycle Fixture Telegram Only", null, "990000001"],
    ] as const) await insertCustomer(db, id, name, mobile, telegram);

    // Won lead with a deposited order in cycle one.
    if (!(await exists(db, "leads", L.won))) {
      await db.transaction().execute(async (trx) => {
        await insertLead(trx, L.won, "CYCLE-WON", "Cycle Fixture Won", C.won, "WhatsApp", "00000001", null);
        await insertOrder(trx, { id: O.won, seq: 1, customer: C.won, lead: L.won, price: 420000, deposit: 210000 });
        await statusEvent(trx, O.won, "quotation_sent", "fixture quotation sent");
        await statusEvent(trx, O.won, "deposit_received", "fixture deposit received");
        await insertQuotation(trx, { id: Q.won, order: O.won, key: "cycle-won", total: 420000, sent: true });
        await sql`
          update public.leads
             set funnel_stage='Won', last_outcome='Customer Confirmed', estimated_value_cents=420000,
                 latest_quote_cents=420000, quotation_sent_at=now() - interval '2 days'
           where id=${L.won}::uuid
        `.execute(trx);
      });
      console.log("SEEDED Won lead with deposited order");
    } else console.log("SKIP Won fixture — already exists");

    // Lost lead with a declined quote.
    if (!(await exists(db, "leads", L.lost))) {
      await db.transaction().execute(async (trx) => {
        await insertLead(trx, L.lost, "CYCLE-LOST", "Cycle Fixture Lost", C.lost, "WhatsApp", "00000002", null);
        await insertOrder(trx, { id: O.lost, seq: 2, customer: C.lost, lead: L.lost, price: 260000 });
        await statusEvent(trx, O.lost, "quotation_sent", "fixture quotation sent");
        await statusEvent(trx, O.lost, "quotation_sent", "fixture decline note");
        await sql`
          update public.orders
             set declined_at=now(),declined_by=${ACTOR}::uuid,declined_reason='Price / Budget',declined_note='Synthetic decline fixture'
           where id=${O.lost}::uuid
        `.execute(trx);
        await sql`
          update public.leads
             set funnel_stage='Lost',closure_reason='Price / Budget',last_outcome='Customer Declined',estimated_value_cents=260000
           where id=${L.lost}::uuid
        `.execute(trx);
      });
      console.log("SEEDED Lost lead with declined quote");
    } else console.log("SKIP Lost fixture — already exists");

    // Live sent quote plus a separate mesh draft on the same current cycle.
    if (!(await exists(db, "leads", L.live))) {
      await db.transaction().execute(async (trx) => {
        await insertLead(trx, L.live, "CYCLE-LIVE", "Cycle Fixture Live Quote", C.live, "WhatsApp", "00000003", null);
        await insertOrder(trx, { id: O.liveQuote, seq: 3, customer: C.live, lead: L.live, price: 318000 });
        await statusEvent(trx, O.liveQuote, "quotation_sent", "fixture live quotation");
        await insertQuotation(trx, { id: Q.live, order: O.liveQuote, key: "cycle-live", total: 318000, sent: true });
        await insertOrder(trx, { id: O.meshDraft, seq: 4, customer: C.live, lead: L.live, productLine: "mesh", price: 0, draft: true });
        await insertQuotation(trx, { id: Q.meshDraft, order: O.meshDraft, key: "cycle-mesh-draft", total: 0, sent: false });
        await sql`
          insert into public.rooms(id,order_id,type,label,position)
          values (${MESH_ROOM}::uuid,${O.meshDraft}::uuid,'Balcony','Balcony',1)
          on conflict (id) do nothing
        `.execute(trx);
        await sql`
          insert into public.mesh_panels(id,room_id,position,width_cm,height_cm,draw,notes)
          values (${MESH_PANEL}::uuid,${MESH_ROOM}::uuid,1,184,210,'Double','Synthetic mesh draft fixture')
          on conflict (id) do nothing
        `.execute(trx);
        await sql`
          update public.leads
             set funnel_stage='Decision Pending',last_outcome='Quotation Sent',estimated_value_cents=318000,
                 quotation_sent_at=now() - interval '2 days',quote_valid_days=7
           where id=${L.live}::uuid
        `.execute(trx);
      });
      console.log("SEEDED live sent quote and mesh draft");
    } else console.log("SKIP live-quote/mesh-draft fixture — already exists");

    // Unresponsive lead: two unanswered outbound follow-ups in the current cycle.
    if (!(await exists(db, "leads", L.unresponsive))) {
      await db.transaction().execute(async (trx) => {
        await insertLead(trx, L.unresponsive, "CYCLE-UNRESPONSIVE", "Cycle Fixture Unresponsive", C.unresponsive, "WhatsApp", "00000004", null);
        for (const days of [8, 3]) {
          await sql`
            insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type,channel,note)
            values (${L.unresponsive}::uuid,now() - (${days}::text || ' days')::interval,'Outbound','Follow-Up','WhatsApp','Synthetic unanswered follow-up')
          `.execute(trx);
        }
        await sql`select public.refresh_lead_interaction_state(${L.unresponsive}::uuid)`.execute(trx);
      });
      console.log("SEEDED Unresponsive lead");
    } else console.log("SKIP Unresponsive fixture — already exists");

    // Customer with lead-less jobs for the attribution/repair browser flow.
    if (!(await exists(db, "orders", O.leadlessA))) {
      await db.transaction().execute(async (trx) => {
        await insertOrder(trx, { id: O.leadlessA, seq: 5, customer: C.leadless, lead: null, price: 188000 });
        await insertOrder(trx, { id: O.leadlessB, seq: 6, customer: C.leadless, lead: null, price: 96000, draft: true });
      });
      console.log("SEEDED customer with lead-less jobs");
    } else console.log("SKIP lead-less-jobs fixture — already exists");

    // Telegram-only lead/customer pair.
    if (!(await exists(db, "leads", L.telegram))) {
      await insertLead(db, L.telegram, "CYCLE-TELEGRAM", "Cycle Fixture Telegram Only", C.telegram, "Telegram", null, "990000001");
      console.log("SEEDED Telegram-only lead");
    } else console.log("SKIP Telegram-only fixture — already exists");

    console.log("Phase 18B jobs/cycles fixtures ready (synthetic data only).");
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
