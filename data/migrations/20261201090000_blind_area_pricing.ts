import { sql, type Kysely } from "kysely";

// Metadata only: existing rates are already per m². Never reprice historical
// orders or rewrite their quoted prices, package snapshots or calc baselines.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`update public.curtain_series set calc_method = 'by_sqm'
    where product_line = 'blind' and calc_method = 'by_width'`.execute(db);
}
export async function down(): Promise<void> {
  // Deliberately retain correct units; reverting code must not relabel area
  // rates as width rates or overwrite pre-existing by_sqm catalogue entries.
}
