import { type Kysely } from "kysely";

// A consultant-written name per mesh panel ("Window 1 (smaller window)"), so
// two openings in the same room can be told apart on the order, the factory
// sheet, the installer page and the generated quotation description. Stored
// verbatim; NULL means unnamed and every display falls back to "Panel N", so
// existing orders render exactly as before. No backfill.
//
// It is a display name only: it is not a draw-rule input (renaming a
// grandfathered panel keeps its exemption) and the invoice source fingerprint
// excludes it, so naming a panel never blocks invoicing or the handoff.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_panels")
    .addColumn("label", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("mesh_panels").dropColumn("label").execute();
}
