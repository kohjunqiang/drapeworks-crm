/**
 * Local-only Phase 18C repair step 6 fixture; never imported by the app.
 *
 *   npx tsx scripts/seed-payments-local.ts --db-url postgresql://127.0.0.1:55439/drapeworks_priority_local
 *
 * The target comes ONLY from --db-url, and it must be a local host: there is
 * no DATABASE_URL fallback (.env is production). Seeds synthetic orders
 * (identified by display id; one fixture customer with no mobile) covering
 * each step-6 rule:
 *   A ledger Zoho deposit           → deposit/zoho
 *   B CRM-only deposit              → deposit/crm_recorded
 *   C S$0 deposit, completed + box  → information line + legacy_checkbox balance
 *   D completed + box (+ later note)→ deposit + legacy_checkbox, dated at the boundary
 *   E completed without the note    → deposit + leave-outstanding decision row
 *   F already-voided deposit row    → nothing planned
 *   G deposit above the invoice     → deposit + manual information line, no balance
 * Fixed UUIDs; existing rows are skipped, so reruns are safe. Requires
 * migration 20261214120000_order_payments.
 */
import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

const USAGE = "Usage: npx tsx scripts/seed-payments-local.ts --db-url <local postgres url>";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function localUrl(argv: string[]): URL {
  if (argv.length !== 2 || argv[0] !== "--db-url" || !argv[1] || argv[1].startsWith("--")) {
    console.error(USAGE);
    process.exit(2);
  }
  let url: URL;
  try {
    url = new URL(argv[1]);
  } catch {
    console.error(USAGE);
    process.exit(2);
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname)) {
    console.error(`Refusing non-local target ${url.hostname}. ${USAGE}`);
    process.exit(2);
  }
  return url;
}

const id = (n: number) => `18c60000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CUSTOMER_ID = id(1);
const DAY_MS = 86_400_000;
// These are pre-go-live legacy fixtures forever, not rows that gradually turn
// into post-go-live orders as wall-clock time passes.
const LEGACY_EVENT_CLOCK_MS = Date.parse("2026-12-01T12:00:00+08:00");
const legacyEventAt = (daysBefore: number) => new Date(LEGACY_EVENT_CLOCK_MS - daysBefore * DAY_MS);

const FLOW = [
  "order_recorded",
  "quotation_sent",
  "deposit_received",
  "po_ready",
  "sent_to_vendor",
  "sent_logistic",
  "shipping_sg",
  "delivered_checked",
  "fulfilment",
  "installation_completed",
  "completed",
] as const;
type Status = (typeof FLOW)[number];

const CHECKBOX_NOTE = "Confirmed remaining balance received in full.";

type Fixture = {
  key: number;
  label: string;
  status: Status;
  quotedCents: number;
  depositCents: number;
  completedNote?: string;
  laterCompletedNote?: string;
  ledger?: { invoiceTotalCents: number; payment: boolean };
  voidedDeposit?: boolean;
};

const FIXTURES: Fixture[] = [
  { key: 101, label: "A ledger Zoho deposit", status: "deposit_received", quotedCents: 300_000, depositCents: 100_000, ledger: { invoiceTotalCents: 300_000, payment: true } },
  { key: 102, label: "B CRM-only deposit", status: "po_ready", quotedCents: 250_000, depositCents: 125_000 },
  { key: 103, label: "C S$0 deposit, completed with the checkbox", status: "completed", quotedCents: 180_000, depositCents: 0, completedNote: `${CHECKBOX_NOTE}\nPAY18C-QA` },
  { key: 104, label: "D completed with the checkbox", status: "completed", quotedCents: 400_000, depositCents: 200_000, completedNote: CHECKBOX_NOTE, laterCompletedNote: "PAY18C-QA later note on a completed order" },
  { key: 105, label: "E completed without the note", status: "completed", quotedCents: 350_000, depositCents: 100_000, completedNote: "PAY18C-QA installed and handed over" },
  { key: 106, label: "F already-voided deposit row", status: "deposit_received", quotedCents: 200_000, depositCents: 50_000, voidedDeposit: true },
  { key: 107, label: "G deposit above the invoice total", status: "completed", quotedCents: 100_000, depositCents: 100_000, completedNote: CHECKBOX_NOTE, ledger: { invoiceTotalCents: 80_000, payment: false } },
];

async function main() {
  const url = localUrl(process.argv.slice(2));
  console.log(`Target: LOCAL (${url.hostname}${url.pathname})`);
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: url.toString(), ssl: false, max: 1 }) }),
  });
  try {
    await db.transaction().execute(async (trx) => {
      const tableCheck = await sql<{ ok: boolean }>`select to_regclass('public.order_payments') is not null as ok`.execute(trx);
      if (!tableCheck.rows[0]?.ok) throw new Error("public.order_payments is missing; apply 20261214120000_order_payments locally first");

      const admin = (await sql<{ id: string }>`
        select id from public.profiles where role = 'admin' and is_active order by created_at limit 1
      `.execute(trx)).rows[0];
      if (!admin) throw new Error("No active admin profile on the local cluster");

      await sql`
        insert into public.customers(id, name)
        values (${CUSTOMER_ID}::uuid, 'PAY18C-QA fixture customer')
        on conflict (id) do nothing
      `.execute(trx);

      for (const fixture of FIXTURES) {
        const orderId = id(fixture.key);
        const exists = await sql<{ display_id: string }>`select display_id from public.orders where id = ${orderId}::uuid`.execute(trx);
        if (exists.rows[0]) {
          console.log(`${fixture.label}: ${exists.rows[0].display_id} (already seeded)`);
          continue;
        }

        await sql`
          insert into public.orders(id, customer_id, consultant_id, development, general_notes, is_draft,
                                    price_quoted_cents, deposit_cents, display_id, seq_year, seq_num)
          values (${orderId}::uuid, ${CUSTOMER_ID}::uuid, ${admin.id}::uuid, 'PAY18C-QA Residences',
                  ${`PAY18C-QA: ${fixture.label}`}, false, ${fixture.quotedCents}, ${fixture.depositCents}, '', 0, 0)
        `.execute(trx);

        // Walk the flow one step at a time so the transition validator accepts
        // every event; the completed event carries the fixture's note.
        const steps = FLOW.slice(0, FLOW.indexOf(fixture.status) + 1);
        const start = 40 + steps.length;
        for (const [index, status] of steps.entries()) {
          const note = status === "completed" ? (fixture.completedNote ?? "PAY18C-QA") : "PAY18C-QA";
          await sql`
            insert into public.order_status_events(order_id, status, note, created_by, created_at)
            values (${orderId}::uuid, ${status}::public.fulfilment_status, ${note}, ${admin.id}::uuid, ${legacyEventAt(start - index)})
          `.execute(trx);
        }
        if (fixture.laterCompletedNote) {
          await sql`
            insert into public.order_status_events(order_id, status, note, created_by, created_at)
            values (${orderId}::uuid, 'completed'::public.fulfilment_status, ${fixture.laterCompletedNote}, ${admin.id}::uuid, ${legacyEventAt(1)})
          `.execute(trx);
        }

        if (fixture.ledger) {
          await sql`
            insert into public.order_invoice_ledger(
              order_id, organization_id, invoice_id, invoice_number, document, invoice_state,
              payment_id, payment_number, payment_state, updated_by)
            values (
              ${orderId}::uuid, 'PAY18C-QA-ORG', ${`PAY18C-QA-INV-${fixture.key}`}, ${`PAY18C-QA-INV-${fixture.key}`},
              ${JSON.stringify({ totalCents: fixture.ledger.invoiceTotalCents })}::jsonb, 'linked',
              ${fixture.ledger.payment ? `PAY18C-QA-PAY-${fixture.key}` : null},
              ${fixture.ledger.payment ? `PAY18C-QA-PAYNO-${fixture.key}` : null},
              ${fixture.ledger.payment ? "linked" : "idle"}, ${admin.id}::uuid)
          `.execute(trx);
        }

        if (fixture.voidedDeposit) {
          await sql`
            insert into public.order_payments(order_id, kind, amount_cents, received_on, source, state, note,
                                              recorded_by, voided_at, voided_by, void_reason)
            values (${orderId}::uuid, 'deposit', ${fixture.depositCents}, current_date, 'crm_recorded', 'linked',
                    'PAY18C-QA fixture deposit', ${admin.id}::uuid, now(), ${admin.id}::uuid, 'PAY18C-QA voided before the repair')
          `.execute(trx);
        }

        const seeded = await sql<{ display_id: string }>`select display_id from public.orders where id = ${orderId}::uuid`.execute(trx);
        console.log(`${fixture.label}: ${seeded.rows[0]?.display_id}`);
      }
    });
    console.log("LOCAL fixture ready.");
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
