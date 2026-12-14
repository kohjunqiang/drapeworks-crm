import { sql, type Kysely } from "kysely";

// Phase 18 removes quote capture from the lead record, but imported and
// historical lead quote data must remain auditable. This snapshot is keyed by
// lead and cascades only because deployed deleteLead already hard-deletes a
// lead row; it is not a new hard-delete path.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table public.lead_legacy_quotes (
      lead_id uuid primary key references public.leads(id) on delete cascade,
      latest_quote_cents integer check (latest_quote_cents >= 0),
      quotation_sent_at timestamptz,
      quotation_breakdown text,
      quote_valid_days integer check (quote_valid_days > 0),
      latest_quote_note text,
      copied_at timestamptz not null default now()
    )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists public.lead_legacy_quotes`.execute(db);
}
