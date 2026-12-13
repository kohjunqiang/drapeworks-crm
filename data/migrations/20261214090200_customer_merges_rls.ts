import { sql, type Kysely } from "kysely";

// Audit rows are visible to the staff roles that can use customer screens. RLS
// remains documentation rather than enforcement because the app connects as
// the table owner; Server Actions perform the real role checks.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table public.customer_merges enable row level security`.execute(db);

  await sql`
    create policy "customer_merges_select_consultant_admin" on public.customer_merges
      for select to authenticated
      using (public.is_consultant() or public.is_admin())
  `.execute(db);
  await sql`
    create policy "customer_merges_insert_consultant_admin" on public.customer_merges
      for insert to authenticated
      with check (public.is_consultant() or public.is_admin())
  `.execute(db);

  await sql`grant select, insert on public.customer_merges to authenticated`.execute(db);
  await sql`revoke update, delete on public.customer_merges from authenticated`.execute(db);
  await sql`revoke all on public.customer_merges from anon`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`revoke all on public.customer_merges from anon, authenticated`.execute(db);
  await sql`drop policy "customer_merges_insert_consultant_admin" on public.customer_merges`.execute(db);
  await sql`drop policy "customer_merges_select_consultant_admin" on public.customer_merges`.execute(db);
  await sql`alter table public.customer_merges disable row level security`.execute(db);
}
