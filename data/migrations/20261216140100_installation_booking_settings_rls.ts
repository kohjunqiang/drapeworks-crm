import { sql, type Kysely } from "kysely";

// Defence in depth for the global customer-notice setting. Server Actions are
// still the access-control surface because the app role bypasses RLS; direct
// API roles may read only as admins and receive no write policies at all.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.installation_booking_settings enable row level security
  `.execute(db);
  await sql`
    revoke all on public.installation_booking_settings from anon, authenticated
  `.execute(db);
  await sql`
    grant select on public.installation_booking_settings to authenticated
  `.execute(db);
  await sql`
    create policy installation_booking_settings_select_admin
      on public.installation_booking_settings
      for select to authenticated
      using (public.is_admin())
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop policy if exists installation_booking_settings_select_admin
      on public.installation_booking_settings
  `.execute(db);
  await sql`
    revoke select on public.installation_booking_settings from authenticated
  `.execute(db);
  await sql`
    alter table public.installation_booking_settings disable row level security
  `.execute(db);
}
