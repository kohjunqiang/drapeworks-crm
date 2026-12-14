import "server-only";
import { sql } from "kysely";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { calculateFinancialValues, type FinancialInvoice } from "./financial-values";

// Closure activity is independent of initiation cohorts and appointment conversion tracking.
export async function loadFinancialValues(period: { start?: Date; end?: Date; now: Date }) {
  let query = db.selectFrom("lead_stage_events as event")
    .innerJoin("leads", "leads.id", "event.lead_id")
    // Phase 18 §E: a Lost enquiry is worth its declined quotes (the quotes of
    // the enquiry that closed), else the lead's estimated value.
    .select(["event.lead_id", "event.from_stage", "event.to_stage", "event.changed_at", sql<number | null>`coalesce((
      select sum(coalesce(q.quoted_total_cents, o.price_quoted_cents))::bigint
        from public.orders o
        left join lateral (
          select oq.quoted_total_cents from public.order_quotations oq
           where oq.order_id = o.id and oq.superseded_at is null
           order by oq.revision desc limit 1
        ) q on true
       where o.lead_id = event.lead_id and o.lead_cycle = event.cycle
         and o.stage = 'declined' and not o.is_draft and o.current_status <> 'order_recorded'
    ), leads.estimated_value_cents)`.as("value_cents")])
    .where(liveLeadSql())
    // Only real stage moves count as Won/Lost: reopened/merged audit rows never do.
    .where("event.kind", "=", "stage")
    .where("event.to_stage", "in", ["Won", "Lost"])
    .where(sql<boolean>`event.from_stage is distinct from event.to_stage`)
    .where("event.changed_at", "<=", period.now);
  if (period.start) query = query.where("event.changed_at", ">=", period.start);
  if (period.end) query = query.where("event.changed_at", "<", period.end);
  const closures = (await query.execute()).map(row => ({ ...row, value_cents: row.value_cents == null ? null : Number(row.value_cents) }));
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
    .where(liveLeadSql())
    // Only real stage moves count as Won/Lost: reopened/merged audit rows never do.
    .where("event.kind", "=", "stage")
    .where("event.to_stage", "in", ["Won", "Lost"])
    .where(sql<boolean>`event.from_stage is distinct from event.to_stage`)
    .where("event.changed_at", "<=", now)
    .distinct().execute();
}
