import { sql, type Kysely } from "kysely";

// Phase 18D expand: lead identity and quote metadata now belong to the
// customer/quote surfaces, so new app code can stop writing these eight leads
// columns while old app code keeps working. Only the two columns that old code
// still requires to be present need relaxing here; the other six are already
// nullable and defaultless.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table public.leads alter column name drop not null`.execute(db);
  await sql`alter table public.leads alter column quote_valid_days drop default`.execute(db);
  await sql`alter table public.leads alter column quote_valid_days drop not null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    update public.leads l
    set name = coalesce(c.name, '')
    from public.customers c
    where c.id = l.customer_id
      and l.name is null
  `.execute(db);
  await sql`update public.leads set quote_valid_days = 7 where quote_valid_days is null`.execute(db);
  await sql`alter table public.leads alter column name set not null`.execute(db);
  await sql`alter table public.leads alter column quote_valid_days set default 7`.execute(db);
  await sql`alter table public.leads alter column quote_valid_days set not null`.execute(db);
}
