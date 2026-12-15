import { sql, type Kysely } from "kysely";

// Phase 19 run 1 — the per-order opt-in for mesh procurement behaviour. Every
// existing order stays false; only the later order-create run may set true for
// newly created mesh orders, and the flag is never changed afterwards.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("orders")
    .addColumn("mesh_po_enabled", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`lock table public.orders in access exclusive mode`.execute(db);

  const enabledOrders = await sql<{ enabled_count: number }>`
    select count(*) filter (where mesh_po_enabled)::int as enabled_count
    from public.orders
  `.execute(db);
  const enabledCount = enabledOrders.rows[0]?.enabled_count ?? 0;
  if (enabledCount !== 0) {
    throw new Error(
      `Refusing to drop mesh_po_enabled because ${enabledCount} orders have it enabled`,
    );
  }

  await db.schema
    .alterTable("orders")
    .dropColumn("mesh_po_enabled")
    .execute();
}
