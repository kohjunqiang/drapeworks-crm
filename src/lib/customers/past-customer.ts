import { sql, type Kysely } from "kysely";

import type { DB } from "../db/schema";
import { STATUS_FLOW } from "../status-flow";
import { PRE_DEPOSIT_ORDER_STATUSES } from "../orders/consultation-selection";

/** Job statuses at deposit_received or later. */
export const DEPOSITED_ORDER_STATUSES: readonly string[] = STATUS_FLOW.filter(
  (status) => !PRE_DEPOSIT_ORDER_STATUSES.includes(status),
);

/**
 * Phase 18A Past customer badge, computed: the lead's customer has a job at
 * deposit_received or later that is not linked to this lead. One bounded
 * query for a whole page of leads (never one query per row). Returns lead id
 * → customer id for the leads that get the badge, so the badge can link to
 * the customer page.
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
    .where(sql<boolean>`exists (
      select 1 from public.orders o
       where o.customer_id = leads.customer_id
         and o.current_status::text = any(${[...DEPOSITED_ORDER_STATUSES]}::text[])
         and o.lead_id is distinct from leads.id
    )`)
    .execute();
  return new Map(rows.flatMap((row) => row.customer_id ? [[row.id, row.customer_id] as const] : []));
}
