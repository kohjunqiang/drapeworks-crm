import { sql, type Kysely } from "kysely";

// Defence in depth only — the app connects as the table owner which bypasses
// RLS, so the Server Actions remain the real access-control surface. These
// policies document and enforce the intended model: rule config is readable
// by every signed-in user but writable only by admins; read receipts are
// strictly per-user rows with no delete path.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table public.reminder_rules enable row level security`.execute(db);
  await sql`alter table public.reminder_read_receipts enable row level security`.execute(db);

  await sql`
    create policy "reminder_rules_select_authenticated" on public.reminder_rules
      for select to authenticated using (true)
  `.execute(db);
  // UPDATE needs the SELECT policy above to see the row at all.
  await sql`
    create policy "reminder_rules_update_admin" on public.reminder_rules
      for update to authenticated
      using (public.is_admin())
      with check (public.is_admin())
  `.execute(db);
  // Rules are seed-managed: no insert/delete path for app roles.

  await sql`
    create policy "reminder_read_receipts_select_own" on public.reminder_read_receipts
      for select to authenticated using (user_id = auth.uid())
  `.execute(db);
  await sql`
    create policy "reminder_read_receipts_insert_own" on public.reminder_read_receipts
      for insert to authenticated
      with check (
        user_id = auth.uid()
        and exists (
          select 1 from public.profiles p
          where p.id = auth.uid() and p.is_active
        )
      )
  `.execute(db);
  await sql`
    create policy "reminder_read_receipts_update_own" on public.reminder_read_receipts
      for update to authenticated
      using (user_id = auth.uid())
      with check (user_id = auth.uid())
  `.execute(db);
  // No delete policy: receipts upsert is_read instead of hard-deleting.

  // Supabase default privileges grant new public tables to the API roles;
  // narrow them to what the policies above actually allow.
  await sql`grant select, update on public.reminder_rules to authenticated`.execute(db);
  await sql`revoke insert, delete on public.reminder_rules from anon, authenticated`.execute(db);
  await sql`grant select, insert, update on public.reminder_read_receipts to authenticated`.execute(db);
  await sql`revoke delete on public.reminder_read_receipts from anon, authenticated`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`revoke select, insert, update, delete on public.reminder_read_receipts from anon, authenticated`.execute(db);
  await sql`revoke select, insert, update, delete on public.reminder_rules from anon, authenticated`.execute(db);

  await sql`drop policy "reminder_read_receipts_update_own" on public.reminder_read_receipts`.execute(db);
  await sql`drop policy "reminder_read_receipts_insert_own" on public.reminder_read_receipts`.execute(db);
  await sql`drop policy "reminder_read_receipts_select_own" on public.reminder_read_receipts`.execute(db);
  await sql`drop policy "reminder_rules_update_admin" on public.reminder_rules`.execute(db);
  await sql`drop policy "reminder_rules_select_authenticated" on public.reminder_rules`.execute(db);

  await sql`alter table public.reminder_read_receipts disable row level security`.execute(db);
  await sql`alter table public.reminder_rules disable row level security`.execute(db);
}
