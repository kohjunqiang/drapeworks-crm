import { sql, type Kysely } from "kysely";

const TABLES = [
  "installation_crews",
  "installation_shifts",
  "installation_links",
  "installation_sessions",
  "installation_tasks",
] as const;

// Staff and portal flows authorize access before using the server-owned DB
// connection. With no table policies, PostgreSQL denies direct API row access.
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of TABLES) {
    const relation = sql.table("public." + table);
    await sql`alter table ${relation} enable row level security`.execute(db);
    await sql`revoke all on table ${relation} from anon, authenticated`.execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of TABLES) {
    await sql`alter table ${sql.table("public." + table)} disable row level security`.execute(db);
  }
}
