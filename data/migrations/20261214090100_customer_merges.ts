import { sql, type Kysely } from "kysely";

// Merge losers are retained as audit evidence. This table records exactly what
// moved even when the customer rows themselves are later edited.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("customer_merges")
    .addColumn("id", "uuid", (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn("survivor_id", "uuid", (col) => col.notNull().references("customers.id").onDelete("restrict"))
    .addColumn("merged_id", "uuid", (col) => col.notNull().references("customers.id").onDelete("restrict"))
    .addColumn("actor_id", "uuid", (col) => col.notNull().references("profiles.id").onDelete("restrict"))
    .addColumn("source", "text", (col) => col.notNull().check(sql`source in ('admin','link','repair')`))
    .addColumn("moved", "jsonb", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) => col.notNull().defaultTo(sql`now()`))
    .execute();

  await sql`create index customer_merges_survivor_idx on public.customer_merges (survivor_id)`.execute(db);
  await sql`create index customer_merges_merged_idx on public.customer_merges (merged_id)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("customer_merges").execute();
}
