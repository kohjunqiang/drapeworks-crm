import { sql, type Kysely } from "kysely";

// The snapshot is audit data: readable by signed-in staff like neighbouring
// lead history, writable only through owner-level repair/migration paths.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table public.lead_legacy_quotes enable row level security`.execute(db);
  await sql`revoke all on public.lead_legacy_quotes from anon, authenticated`.execute(db);
  await sql`grant select on public.lead_legacy_quotes to authenticated`.execute(db);
  await sql`
    create policy lead_legacy_quotes_read on public.lead_legacy_quotes
      for select to authenticated using (true)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop policy if exists lead_legacy_quotes_read on public.lead_legacy_quotes`.execute(db);
  await sql`revoke select on public.lead_legacy_quotes from authenticated`.execute(db);
  await sql`alter table public.lead_legacy_quotes disable row level security`.execute(db);
}
