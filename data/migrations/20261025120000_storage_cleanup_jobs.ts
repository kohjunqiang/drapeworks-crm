import { sql, type Kysely } from "kysely";

// Durable outbox for Supabase Storage object deletion. Order deletion commits
// rows here in the same transaction that removes the order's DB rows, then
// returns immediately — a slow or unavailable bucket can no longer hold the
// admin's redirect hostage, and the queue rows share the order's atomic fate.
//
// Jobs carry no foreign key to orders: the order row is gone by the time the
// worker drains the queue, and the job must survive it. Concurrency is
// handled by the claim query (SELECT ... FOR UPDATE SKIP LOCKED inside the
// UPDATE); claimed_by holds a per-claim token so a stale worker cannot
// overwrite a fresh lease. attempts/next_attempt_at drive bounded backoff;
// max_attempts marks the job terminally 'failed' rather than looping forever.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create type public.storage_cleanup_job_status as enum ('pending', 'completed', 'failed')
  `.execute(db);

  await db.schema
    .createTable("storage_cleanup_jobs")
    .addColumn("id", "uuid", (c) =>
      c.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("bucket", "text", (c) => c.notNull())
    .addColumn("storage_path", "text", (c) => c.notNull())
    .addColumn("order_id", "uuid")
    .addColumn("context", "text", (c) => c.notNull())
    .addColumn("status", sql`public.storage_cleanup_job_status`, (c) =>
      c.notNull().defaultTo(sql`'pending'`),
    )
    .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("max_attempts", "integer", (c) => c.notNull().defaultTo(10))
    .addColumn("next_attempt_at", "timestamptz", (c) =>
      c.notNull().defaultTo(sql`now()`),
    )
    .addColumn("claimed_by", "text")
    .addColumn("lease_expires_at", "timestamptz")
    .addColumn("last_error", "text")
    .addColumn("completed_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (c) =>
      c.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (c) =>
      c.notNull().defaultTo(sql`now()`),
    )
    .execute();

  // The claim only ever scans pending, due, unclaimed rows — keep that partial.
  await sql`
    create index storage_cleanup_jobs_pending_idx
      on public.storage_cleanup_jobs (next_attempt_at)
      where status = 'pending'
  `.execute(db);

  await sql`
    create trigger storage_cleanup_jobs_set_updated_at
      before update on public.storage_cleanup_jobs
      for each row execute function public.set_updated_at()
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("storage_cleanup_jobs").execute();
  await sql`drop type public.storage_cleanup_job_status`.execute(db);
}
