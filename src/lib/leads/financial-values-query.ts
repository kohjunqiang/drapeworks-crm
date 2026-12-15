import "server-only";
import { sql } from "kysely";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { calculateFinancialValues, financialEnquiryKey, type FinancialInvoice } from "./financial-values";

// Phase 18 §E: a Lost enquiry is worth its declined quotes (the quotes of
// the enquiry that closed), else the lead's estimated value — but only when
// the closure is the lead's current cycle. Older losses carry no provable
// estimate, so they fall through as missing rather than borrowing today's.
export function closureValueCentsSql() {
  return sql<number | null>`coalesce((
      select sum(coalesce(q.quoted_total_cents, o.price_quoted_cents))::bigint
        from public.orders o
        left join lateral (
          select oq.quoted_total_cents from public.order_quotations oq
           where oq.order_id = o.id and oq.superseded_at is null
           order by oq.revision desc limit 1
        ) q on true
       where o.lead_id = event.lead_id and o.lead_cycle is not distinct from event.cycle
         and o.stage = 'declined' and not o.is_draft and o.current_status <> 'order_recorded'
    ), case when event.cycle is not distinct from leads.cycle then leads.estimated_value_cents end)`;
}

// Closure activity is independent of initiation cohorts and appointment conversion tracking.
export async function loadFinancialValues(period: { start?: Date; end?: Date; now: Date }) {
  let query = db.selectFrom("lead_stage_events as event")
    .innerJoin("leads", "leads.id", "event.lead_id")
    .select(["event.lead_id", "event.cycle", "event.from_stage", "event.to_stage", "event.changed_at", closureValueCentsSql().as("value_cents")])
    .where(liveLeadSql())
    // Only real stage moves count as Won/Lost: reopened/merged audit rows never do.
    .where("event.kind", "=", "stage")
    .where("event.to_stage", "in", ["Won", "Lost"])
    .where(sql<boolean>`event.from_stage is distinct from event.to_stage`)
    .where("event.changed_at", "<=", period.now);
  if (period.start) query = query.where("event.changed_at", ">=", period.start);
  if (period.end) query = query.where("event.changed_at", "<", period.end);
  const closures = (await query.execute()).map(row => ({ ...row, value_cents: row.value_cents == null ? null : Number(row.value_cents) }));
  const wonKeys = [...new Map(closures.filter(event => event.to_stage === "Won")
    .map((event): [string, { leadId: string; cycle: number | null }] => [financialEnquiryKey(event.lead_id, event.cycle), { leadId: event.lead_id, cycle: event.cycle }])).values()];
  const invoices = wonKeys.length ? (await sql<FinancialInvoice>`
    select o.lead_id, o.lead_cycle, o.id as order_id, o.stage::text as stage, l.organization_id, l.invoice_id, l.invoice_state,
      l.document, l.verified_fingerprint, l.claim_token, l.claim_kind, l.legacy_unresolved
    from public.orders o left join public.order_invoice_ledger l on l.order_id = o.id
    where not o.is_draft and o.stage = 'order' and (${sql.join(wonKeys.map(key => sql`(o.lead_id = ${key.leadId}::uuid and o.lead_cycle is not distinct from ${key.cycle}::integer)`), sql` or `)})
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
