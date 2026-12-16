import { sql, type Kysely } from "kysely";

const DEFAULT_CREW_ID = "00000000-0000-4000-8000-000000000001";

// Seed the initial crew before accepting availability. Admins configure PINs
// through the CRM, so the migration does not ship sign-in credentials.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    insert into public.installation_crews (id, name)
    values (${DEFAULT_CREW_ID}, 'Installation team')
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    delete from public.installation_crews
    where id = ${DEFAULT_CREW_ID}
  `.execute(db);
}
