import { sql, type Kysely } from "kysely";

// Estimate worksheets contain customer pricing, so consultants and admins get
// table privileges while anonymous access stays denied if RLS is enforced.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table public.appointment_estimates enable row level security`.execute(db);

  await sql`
    create policy "appointment_estimates_select_consultant_admin" on public.appointment_estimates
      for select to authenticated
      using (public.is_consultant() or public.is_admin())
  `.execute(db);
  await sql`
    create policy "appointment_estimates_insert_consultant_admin" on public.appointment_estimates
      for insert to authenticated
      with check (public.is_consultant() or public.is_admin())
  `.execute(db);
  await sql`
    create policy "appointment_estimates_update_consultant_admin" on public.appointment_estimates
      for update to authenticated
      using (public.is_consultant() or public.is_admin())
      with check (public.is_consultant() or public.is_admin())
  `.execute(db);
  await sql`grant select, insert, update on public.appointment_estimates to authenticated`.execute(db);
  await sql`revoke delete on public.appointment_estimates from authenticated`.execute(db);
  await sql`revoke all on public.appointment_estimates from anon`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`revoke all on public.appointment_estimates from anon, authenticated`.execute(db);

  await sql`drop policy "appointment_estimates_update_consultant_admin" on public.appointment_estimates`.execute(db);
  await sql`drop policy "appointment_estimates_insert_consultant_admin" on public.appointment_estimates`.execute(db);
  await sql`drop policy "appointment_estimates_select_consultant_admin" on public.appointment_estimates`.execute(db);

  await sql`alter table public.appointment_estimates disable row level security`.execute(db);
}
