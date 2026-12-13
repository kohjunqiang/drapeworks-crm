// scripts/setup-storage-cleanup-local.ts
//
// One-shot, idempotent bootstrap for the DISPOSABLE local Postgres used to
// develop the storage-cleanup outbox. It applies ONLY the two new
// storage_cleanup_jobs migrations — plus the set_updated_at trigger function
// they depend on and the anon/authenticated roles the revoke needs — so
// kysely-codegen and the verifier have a real table to work against.
//
// Hard guard: refuses to run unless the target is exactly
//   postgres(ql)://<user>@127.0.0.1:55439/postgres
// No dotenv, no fallback — the production .env cannot leak in by accident.
//
//   DATABASE_URL=postgresql://jason@127.0.0.1:55439/postgres \
//     node --import tsx scripts/setup-storage-cleanup-local.ts
//
// Re-running is safe: it exits cleanly when the table already exists.

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import * as jobsMigration from "../data/migrations/20261025120000_storage_cleanup_jobs";
import * as rlsMigration from "../data/migrations/20261025120100_storage_cleanup_jobs_rls";

const EXPECTED_HOST = "127.0.0.1";
const EXPECTED_PORT = "55439";
const EXPECTED_DB = "postgres";

function guardedUrl(): string {
  const raw = process.argv[2] ?? process.env.DATABASE_URL ?? "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      "Pass the disposable cluster URL as argv[2] or DATABASE_URL, e.g. postgresql://jason@127.0.0.1:55439/postgres",
    );
  }
  const ok =
    (url.protocol === "postgresql:" || url.protocol === "postgres:") &&
    url.hostname === EXPECTED_HOST &&
    url.port === EXPECTED_PORT &&
    url.pathname === `/${EXPECTED_DB}`;
  if (!ok) {
    throw new Error(
      `Refusing to run: target must be exactly ${EXPECTED_HOST}:${EXPECTED_PORT}/${EXPECTED_DB} — this script mutates the database it is pointed at.`,
    );
  }
  return raw;
}

async function main() {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: guardedUrl(), max: 1, ssl: false }),
    }),
  });
  try {
    const existing = await sql<{ name: string | null }>`
      select to_regclass('public.storage_cleanup_jobs') as name
    `.execute(db);
    if (existing.rows[0].name !== null) {
      console.log("storage_cleanup_jobs already present — nothing to do");
      return;
    }

    // Phase-1 prerequisite the migration's trigger relies on.
    await sql`
      create or replace function public.set_updated_at() returns trigger
      language plpgsql as $$
      begin
        new.updated_at = now();
        return new;
      end
      $$
    `.execute(db);

    // The RLS migration revokes from anon/authenticated; a bare local cluster
    // lacks those Supabase roles, so ensure them without failing if present.
    await sql`
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then
          create role anon nologin;
        end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then
          create role authenticated nologin;
        end if;
      end
      $$
    `.execute(db);

    await jobsMigration.up(db);
    await rlsMigration.up(db);
    console.log("applied: storage_cleanup_jobs + rls migrations");
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
