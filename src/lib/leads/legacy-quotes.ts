import type { Kysely, Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";

// PM should-fix 1: the imported Latest Quotation Note / Quotation Breakdown
// snapshot (lead_legacy_quotes), read-only on the lead page — this lead's row
// and any row of a lead merged into it as an earlier enquiry.

type Executor = Kysely<DB> | Transaction<DB>;

export type LegacyQuoteNote = {
  /** Set when the note came from a lead merged into this one. */
  leadRef: string | null;
  latestQuoteCents: number | null;
  quotationSentAt: Date | string | null;
  quoteValidDays: number | null;
  latestQuoteNote: string | null;
  quotationBreakdown: string | null;
};

export async function loadEarlierQuoteNotes(executor: Executor, leadId: string): Promise<LegacyQuoteNote[]> {
  // `leads` has columns with the same names (latest_quote_cents, …), so every
  // column is qualified: an unqualified one is ambiguous in Postgres.
  const rows = await executor.selectFrom("lead_legacy_quotes")
    .innerJoin("leads", "leads.id", "lead_legacy_quotes.lead_id")
    .select([
      "lead_legacy_quotes.lead_id as lead_id",
      "leads.lead_ref as lead_ref",
      "lead_legacy_quotes.latest_quote_cents as latest_quote_cents",
      "lead_legacy_quotes.quotation_sent_at as quotation_sent_at",
      "lead_legacy_quotes.quote_valid_days as quote_valid_days",
      "lead_legacy_quotes.latest_quote_note as latest_quote_note",
      "lead_legacy_quotes.quotation_breakdown as quotation_breakdown",
    ])
    .where((eb) => eb.or([eb("lead_legacy_quotes.lead_id", "=", leadId), eb("leads.merged_into_lead_id", "=", leadId)]))
    .orderBy("leads.created_at", "asc")
    .execute();
  return rows.map((row) => ({
    leadRef: row.lead_id === leadId ? null : row.lead_ref,
    latestQuoteCents: row.latest_quote_cents,
    quotationSentAt: row.quotation_sent_at,
    quoteValidDays: row.quote_valid_days,
    latestQuoteNote: row.latest_quote_note,
    quotationBreakdown: row.quotation_breakdown,
  }));
}
