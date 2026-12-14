import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { latestQuotationJoin, quoteDateFacts, quoteSentAtSql } from "@/lib/orders/quote-facts";
import type { SgDate } from "./sg-date";
import { todayInSingapore } from "./sg-date";

// Phase 18 §E: `order_quotations` is the only quote store. A lead's "current
// quotes" are the live (not declined), non-draft, quote-stage jobs of its
// current enquiry, each with its latest quotation. Pipeline value and priority
// use the sum of the live SENT quotes, else the lead's estimated value; the
// quote-aged rule uses the oldest sent quote and the quote-expired rule the
// earliest expiry. No reader uses the old lead quote fields any more.

export const DEFAULT_QUOTE_VALID_DAYS = 7;

export type CurrentQuote = {
  id: string;
  displayId: string;
  productLine: string;
  consultantId: string | null;
  /** "sent" = current_status quotation_sent; "draft" = order_recorded (submitted, not yet sent). */
  status: "sent" | "draft";
  sentAt: SgDate | null;
  /** Effective expiry: the quotation's expiry date, else sent date + the default validity. */
  validUntil: SgDate | null;
  totalCents: number;
};

type Executor = Kysely<DB> | Transaction<DB>;

type CurrentQuoteRow = {
  lead_id: string;
  id: string;
  display_id: string;
  product_line: string;
  consultant_id: string | null;
  current_status: string;
  created_at: Date;
  sent_at: Date | null;
  expiry_date: string | null;
  total_cents: number | string | null;
};

/** The pricing setting quote_valid_days_default (initially 7). */
export async function loadQuoteValidDaysDefault(executor: Executor): Promise<number> {
  const row = await executor.selectFrom("pricing_assumptions")
    .select("quote_valid_days_default")
    .where("singleton", "=", true)
    .executeTakeFirst();
  return row?.quote_valid_days_default ?? DEFAULT_QUOTE_VALID_DAYS;
}

export function toCurrentQuote(row: Omit<CurrentQuoteRow, "lead_id">, validDaysDefault: number, today: SgDate = todayInSingapore()): CurrentQuote {
  const sent = row.current_status === "quotation_sent";
  const dates = quoteDateFacts(row.current_status, { sentAt: row.sent_at, expiryDate: row.expiry_date }, validDaysDefault, today);
  return {
    id: row.id,
    displayId: row.display_id,
    productLine: row.product_line,
    consultantId: row.consultant_id,
    status: sent ? "sent" : "draft",
    sentAt: sent ? dates.sentOn : null,
    validUntil: dates.validUntil,
    totalCents: Number(row.total_cents ?? 0),
  };
}

/**
 * Current quotes for several leads at once (one query). Sent date falls back
 * to the first quotation_sent status event for a quote sent before the
 * quotation recorded it.
 */
export async function loadCurrentQuotesByLead(
  executor: Executor,
  leadIds: readonly string[],
  validDaysDefault?: number,
): Promise<Map<string, CurrentQuote[]>> {
  const byLead = new Map<string, CurrentQuote[]>();
  const ids = [...new Set(leadIds)];
  if (!ids.length) return byLead;
  const days = validDaysDefault ?? await loadQuoteValidDaysDefault(executor);
  const rows = await sql<CurrentQuoteRow>`
    select o.lead_id, o.id, o.display_id, o.product_line::text as product_line, o.consultant_id,
           o.current_status::text as current_status, o.created_at,
           ${quoteSentAtSql} as sent_at,
           q.expiry_date::text as expiry_date,
           coalesce(q.quoted_total_cents, o.price_quoted_cents) as total_cents
      from public.orders o
      join public.leads l on l.id = o.lead_id
      ${latestQuotationJoin}
     where o.lead_id = any(${ids}::uuid[])
       and o.lead_cycle = l.cycle
       and o.stage = 'quote'
       and not o.is_draft
     order by o.created_at asc, o.id asc
  `.execute(executor);
  const today = todayInSingapore();
  for (const row of rows.rows) {
    const list = byLead.get(row.lead_id) ?? [];
    list.push(toCurrentQuote(row, days, today));
    byLead.set(row.lead_id, list);
  }
  return byLead;
}

/** `leadCurrentQuotes(leadId)` (spec §E). */
export async function leadCurrentQuotes(executor: Executor, leadId: string, validDaysDefault?: number): Promise<CurrentQuote[]> {
  return (await loadCurrentQuotesByLead(executor, [leadId], validDaysDefault)).get(leadId) ?? [];
}

export const sentQuotes = (quotes: readonly CurrentQuote[]) => quotes.filter((quote) => quote.status === "sent");

/** Sum of the live sent quotes, or null when none is sent. */
export function sentQuotesTotalCents(quotes: readonly CurrentQuote[]): number | null {
  const sent = sentQuotes(quotes);
  return sent.length ? sent.reduce((sum, quote) => sum + quote.totalCents, 0) : null;
}

/**
 * The value pipeline and priority use: the sum of live sent quotes, else the
 * lead's estimated value (null when neither is known).
 */
export function leadValueCents(quotes: readonly CurrentQuote[], estimatedValueCents: number | null | undefined): number | null {
  return sentQuotesTotalCents(quotes) ?? estimatedValueCents ?? null;
}

const bySentDate = (a: CurrentQuote, b: CurrentQuote) =>
  String(a.sentAt ?? "9999").localeCompare(String(b.sentAt ?? "9999")) || a.displayId.localeCompare(b.displayId);
const byExpiry = (a: CurrentQuote, b: CurrentQuote) =>
  String(a.validUntil ?? "9999").localeCompare(String(b.validUntil ?? "9999")) || a.displayId.localeCompare(b.displayId);

export function oldestSentQuote(quotes: readonly CurrentQuote[]): CurrentQuote | null {
  return sentQuotes(quotes).filter((quote) => quote.sentAt).sort(bySentDate)[0] ?? null;
}

export function earliestExpiringQuote(quotes: readonly CurrentQuote[]): CurrentQuote | null {
  return sentQuotes(quotes).filter((quote) => quote.validUntil).sort(byExpiry)[0] ?? null;
}

/**
 * The funnel engine's quote inputs from the current quotes: the quote-aged
 * rule reads the oldest sent quote with the default validity; the additive
 * quote-expired rule reads the earliest effective expiry.
 */
export function engineQuoteInputs(quotes: readonly CurrentQuote[], validDaysDefault: number) {
  const oldest = oldestSentQuote(quotes);
  const expiring = earliestExpiringQuote(quotes);
  return {
    quotation_sent_at: oldest?.sentAt ?? null,
    quote_valid_days: validDaysDefault,
    quotation_display_id: oldest?.displayId ?? null,
    quote_expires_on: expiring?.validUntil ?? null,
    quote_expiring_job: expiring ? { id: expiring.id, display_id: expiring.displayId } : null,
  };
}

/** "DW-2026-0201 S$2,400.00 · DW-2026-0202 S$900.00" style lines for the calendar. */
export function currentQuoteLines(quotes: readonly CurrentQuote[], money: (cents: number) => string): string[] {
  return quotes.map((quote) => `${quote.displayId} · ${quote.productLine === "mesh" ? "Mesh" : "Curtains"} · ${money(quote.totalCents)} · ${quote.status === "sent" ? `sent${quote.validUntil ? `, valid until ${quote.validUntil}` : ""}` : "not sent yet"}`);
}
