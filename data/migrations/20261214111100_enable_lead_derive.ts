import { sql, type Kysely } from "kysely";

// PRE-PUSH MIGRATION: the coordinator holds this file out of the normal expand
// deploy and applies it only after repair steps 3-5 have executed, immediately
// before the Phase 18 code push.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table public.orders enable trigger orders_derive_lead`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table public.orders disable trigger orders_derive_lead`.execute(db);
}
