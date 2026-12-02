import "server-only";
import { sql } from "kysely";
import { db } from "@/lib/db/kysely";
import { calculateFinancialValues, type FinancialInvoice } from "./financial-values";

// Closure activity is independent of initiation cohorts and appointment conversion tracking.
export async function loadFinancialValues(period: { start?: Date; end?: Date; now: Date }) {
  let query = db.selectFrom("lead_stage_events as event")
    .innerJoin("leads", "leads.id", "event.lead_id")
    .select(["event.lead_id", "event.from_stage", "event.to_stage", "event.changed_at", "leads.latest_quote_cents"])
    .where("leads.is_archived", "=", false)
    .where("event.to_stage", "in", ["Won", "Lost"])
    .where(sql<boolean>`event.from_stage is distinct from event.to_stage`)
    .where("event.changed_at", "<=", period.now);
  if (period.start) query = query.where("event.changed_at", ">=", period.start);
  if (period.end) query = query.where("event.changed_at", "<", period.end);
  const closures = await query.execute();
  const wonLeadIds = [...new Set(closures.filter(event => event.to_stage === "Won").map(event => event.lead_id))];
  const invoices = wonLeadIds.length ? (await sql<FinancialInvoice>`
    select o.lead_id, o.id as order_id, l.organization_id, l.invoice_id, l.invoice_state,
      l.document, l.verified_fingerprint, l.claim_token, l.claim_kind, l.legacy_unresolved
    from public.orders o left join public.order_invoice_ledger l on l.order_id = o.id
    where not o.is_draft and o.lead_id in (${sql.join(wonLeadIds.map(id => sql`${id}::uuid`))})
  `.execute(db)).rows : [];
  return calculateFinancialValues(closures, invoices, period);
}

export async function loadClosureMonths(now: Date) {
  return db.selectFrom("lead_stage_events as event")
    .innerJoin("leads", "leads.id", "event.lead_id")
    .select(sql<string>`to_char(event.changed_at at time zone 'Asia/Singapore', 'YYYY-MM')`.as("month"))
    .where("leads.is_archived", "=", false)
    .where("event.to_stage", "in", ["Won", "Lost"])
    .where(sql<boolean>`event.from_stage is distinct from event.to_stage`)
    .where("event.changed_at", "<=", now)
    .distinct().execute();
}
