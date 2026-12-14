import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { toSgDate, type SgDate } from "@/lib/leads/sg-date";
import { quoteValidUntil } from "./tabs";

// UI-B1: one definition of a job's quote facts, shared by the Quotes tab, the
// lead page's jobs (loadLeadJobs) and the lead's current quotes
// (loadCurrentQuotesByLead), so the sent date, "valid until" and "expired"
// never disagree between screens. The sent instant is the latest live
// quotation's sent_at, else the job's first quotation_sent status event (a
// quote sent before the quotation recorded it).

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * `left join lateral … q` — the latest live (not superseded) quotation of the
 * job aliased `o`. Exposes q.sent_at, q.expiry_date and q.quoted_total_cents.
 */
export const latestQuotationJoin = sql`
  left join lateral (
    select oq.sent_at, oq.expiry_date, oq.quoted_total_cents
      from public.order_quotations oq
     where oq.order_id = o.id and oq.superseded_at is null
     order by oq.revision desc
     limit 1
  ) q on true
`;

/** The effective sent instant for the job aliased `o` joined to `q` (above). */
export const quoteSentAtSql = sql<Date | null>`coalesce(q.sent_at, (
  select min(e.created_at) from public.order_status_events e
   where e.order_id = o.id and e.status = 'quotation_sent'
))`;

export type JobQuoteFacts = {
  /** Effective sent instant (quotation sent_at, else the first quotation_sent event). */
  sentAt: Date | null;
  /** The latest live quotation's expiry date (YYYY-MM-DD), if it has one. */
  expiryDate: string | null;
  /** The latest live quotation's total, else the job's quoted price (cents). */
  totalCents: number;
};

/** Quote facts for several jobs at once (one query). */
export async function loadJobQuoteFacts(executor: Executor, orderIds: readonly string[]): Promise<Map<string, JobQuoteFacts>> {
  const ids = [...new Set(orderIds)];
  const facts = new Map<string, JobQuoteFacts>();
  if (!ids.length) return facts;
  const rows = await sql<{ order_id: string; sent_at: Date | null; expiry_date: string | null; total_cents: number | string | null }>`
    select o.id as order_id,
           ${quoteSentAtSql} as sent_at,
           q.expiry_date::text as expiry_date,
           coalesce(q.quoted_total_cents, o.price_quoted_cents) as total_cents
      from public.orders o
      ${latestQuotationJoin}
     where o.id = any(${ids}::uuid[])
  `.execute(executor);
  for (const row of rows.rows) {
    facts.set(row.order_id, {
      sentAt: row.sent_at ? new Date(row.sent_at) : null,
      expiryDate: row.expiry_date,
      totalCents: Number(row.total_cents ?? 0),
    });
  }
  return facts;
}

export type QuoteDateFacts = {
  /** Sent instant, kept once the job has left order_recorded. */
  sentAt: Date | null;
  sentOn: SgDate | null;
  /** Effective expiry while the quote is out (quotation_sent) — else null. */
  validUntil: SgDate | null;
  expired: boolean;
};

/**
 * Sent date, effective expiry and expired flag from a job's status and its
 * quote facts: the expiry is the quotation's expiry date, else the sent date
 * plus quote_valid_days_default (spec D5).
 */
export function quoteDateFacts(
  currentStatus: string,
  facts: Pick<JobQuoteFacts, "sentAt" | "expiryDate"> | null | undefined,
  validDaysDefault: number,
  today: SgDate,
): QuoteDateFacts {
  const sentAt = currentStatus !== "order_recorded" && facts?.sentAt ? new Date(facts.sentAt) : null;
  const validUntil = currentStatus === "quotation_sent"
    ? quoteValidUntil(facts?.expiryDate ?? null, facts?.sentAt ?? null, validDaysDefault)
    : null;
  return {
    sentAt,
    sentOn: sentAt ? toSgDate(sentAt) : null,
    validUntil,
    expired: Boolean(validUntil && validUntil < today),
  };
}
