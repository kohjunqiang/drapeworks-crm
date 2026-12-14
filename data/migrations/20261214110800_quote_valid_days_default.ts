import { sql, type Kysely } from "kysely";

// Quote validity becomes an organisation setting in Phase 18 rather than a
// value edited independently on every lead. The singleton pricing assumptions
// row is the existing home for commercial defaults.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.pricing_assumptions
      add column quote_valid_days_default integer not null default 7
  `.execute(db);
  await sql`
    alter table public.pricing_assumptions
      add constraint pricing_assumptions_quote_valid_days_default_positive
        check (quote_valid_days_default > 0)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.pricing_assumptions
      drop constraint if exists pricing_assumptions_quote_valid_days_default_positive
  `.execute(db);
  await sql`
    alter table public.pricing_assumptions
      drop column if exists quote_valid_days_default
  `.execute(db);
}
