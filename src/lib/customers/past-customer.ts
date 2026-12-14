import { sql, type Kysely, type RawBuilder } from "kysely";

import type { DB } from "../db/schema";
import { STATUS_FLOW } from "../status-flow";
import { PRE_DEPOSIT_ORDER_STATUSES } from "../orders/consultation-selection";

/** Job statuses at deposit_received or later. */
export const DEPOSITED_ORDER_STATUSES: readonly string[] = STATUS_FLOW.filter(
  (status) => !PRE_DEPOSIT_ORDER_STATUSES.includes(status),
);

// Phase 18 §F: Past customer = the lead has an Order (stage 'order', i.e. a
// deposit was recorded) in an EARLIER enquiry. The current enquiry's own
// order never makes the customer "past"; a merged-in lead's orders were
// renumbered onto the survivor's earlier enquiries, so checking the
// survivor's own jobs covers them. This file is the one definition: the SQL
// fragment below and the pure isPastCustomer agree.

/** Pure form, for a lead and its jobs already in memory. */
export function isPastCustomer(
  lead: { cycle: number },
  jobs: ReadonlyArray<{ stage: string; lead_cycle: number | null; is_draft?: boolean }>,
): boolean {
  return jobs.some((job) => !job.is_draft && job.stage === "order" && job.lead_cycle !== null && job.lead_cycle < lead.cycle);
}

/** SQL form: `exists(...)` against the lead aliased as `leadAlias`. */
export function pastCustomerLeadSql(leadAlias = "leads"): RawBuilder<boolean> {
  const lead = sql.table(leadAlias);
  return sql<boolean>`exists (
    select 1 from public.orders past_o
     where past_o.lead_id = ${lead}.id
       and not past_o.is_draft
       and past_o.stage = 'order'
       and past_o.lead_cycle < ${lead}.cycle
  )`;
}

/**
 * Past customer badge for a page of leads, in one query. Returns lead id →
 * customer id for the leads that get the badge (the badge links to the
 * customer page).
 */
export async function loadPastCustomers(
  db: Kysely<DB>,
  leadIds: readonly string[],
): Promise<Map<string, string>> {
  if (leadIds.length === 0) return new Map();
  const rows = await db
    .selectFrom("leads")
    .select(["leads.id", "leads.customer_id"])
    .where("leads.id", "in", [...leadIds])
    .where(pastCustomerLeadSql("leads"))
    .execute();
  return new Map(rows.flatMap((row) => row.customer_id ? [[row.id, row.customer_id] as const] : []));
}

/** Customer-level form (customer list/page): any of its unmerged leads qualifies. */
export function pastCustomerCustomerSql(customerIdRef: RawBuilder<string> | ReturnType<typeof sql.ref>): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from public.leads past_l
     where past_l.customer_id = ${customerIdRef}
       and past_l.merged_into_lead_id is null
       and ${pastCustomerLeadSql("past_l")}
  )`;
}

export async function loadPastCustomerIds(db: Kysely<DB>, customerIds: readonly string[]): Promise<Set<string>> {
  if (customerIds.length === 0) return new Set();
  const rows = await db
    .selectFrom("customers")
    .select("customers.id")
    .where("customers.id", "in", [...customerIds])
    .where(pastCustomerCustomerSql(sql.ref("customers.id")))
    .execute();
  return new Set(rows.map((row) => row.id));
}
