import { sql, type Kysely } from "kysely";

// Queue access is worker-only. The app connects as the table owner (which
// bypasses RLS anyway), so no policies are created — this is the same
// revoke-all defence-in-depth used for zoho_pending_connections and
// lead_import_baselines: if an exposed role ever reaches this table, it finds
// nothing rather than a permissive default.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.storage_cleanup_jobs enable row level security
  `.execute(db);
  await sql`
    revoke all on public.storage_cleanup_jobs from anon, authenticated
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    grant all on public.storage_cleanup_jobs to anon, authenticated
  `.execute(db);
  await sql`
    alter table public.storage_cleanup_jobs disable row level security
  `.execute(db);
}
