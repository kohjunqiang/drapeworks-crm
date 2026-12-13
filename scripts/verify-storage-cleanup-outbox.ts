// scripts/verify-storage-cleanup-outbox.ts
//
// Bounded verification of the storage_cleanup_jobs outbox against the
// DISPOSABLE local Postgres prepared by setup-storage-cleanup-local.ts —
// never a shared or remote database. Exercises the real concurrency, retry
// and atomicity behaviour the unit tests can only mock:
//
//   - enqueue inside a rolled-back transaction leaves no rows
//   - FOR UPDATE SKIP LOCKED claims on SEPARATE connections partition work
//   - an expired lease is re-claimable (worker crash recovery)
//   - retry bumps attempts/next_attempt_at; max_attempts -> terminal 'failed'
//   - a stale claim token can neither complete nor fail a re-claimed job
//   - RLS is enabled and anon/authenticated hold no privileges
//   - down() drops the objects; the script re-applies them so the cluster is
//     left ready for kysely-codegen
//
// Hard guard: refuses to run unless the target is exactly
//   postgres(ql)://<user>@127.0.0.1:55439/postgres
// No dotenv — the production .env cannot leak in by accident. Nothing here
// touches Supabase Storage: marks are exercised directly, not via a remover.
//
//   node --import tsx scripts/setup-storage-cleanup-local.ts   # once
//   node --import tsx scripts/verify-storage-cleanup-outbox.ts

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import {
  claimStorageCleanupJobs,
  enqueueStorageCleanup,
  markStorageCleanupAttemptFailed,
  markStorageCleanupJobsCompleted,
  type StorageCleanupDB,
} from "../src/lib/storage-cleanup/jobs";
import * as jobsMigration from "../data/migrations/20261025120000_storage_cleanup_jobs";
import * as rlsMigration from "../data/migrations/20261025120100_storage_cleanup_jobs_rls";

function assert(condition: unknown, label: string): void {
  if (!condition) {
    console.error(`FAIL ${label}`);
    throw new Error(label);
  }
  console.log(`  ok ${label}`);
}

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
    url.hostname === "127.0.0.1" &&
    url.port === "55439" &&
    url.pathname === "/postgres";
  if (!ok) {
    throw new Error(
      "Refusing to run: target must be exactly 127.0.0.1:55439/postgres — this script mutates the database it is pointed at.",
    );
  }
  return raw;
}

function connect(): Kysely<StorageCleanupDB> {
  return new Kysely<StorageCleanupDB>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: guardedUrl(), max: 1, ssl: false }),
    }),
  });
}

async function main() {
  const db = connect();
  try {
    const present = await sql<{ name: string | null }>`
      select to_regclass('public.storage_cleanup_jobs') as name
    `.execute(db);
    if (present.rows[0].name === null) {
      throw new Error(
        "storage_cleanup_jobs is missing — run scripts/setup-storage-cleanup-local.ts first",
      );
    }
    // Repeatable runs: leftovers from a previous pass would break the counts.
    await sql`truncate table public.storage_cleanup_jobs`.execute(db);

    console.log("atomicity: enqueue inside a rolled-back transaction");
    await db
      .transaction()
      .execute(async (trx) => {
        await enqueueStorageCleanup(
          trx,
          [
            { bucket: "room-photos", path: "orders/rollback/a.jpg" },
            { bucket: "completion-photos", path: "orders/rollback/b.jpg" },
          ],
          { orderId: null, context: "verify-rollback" },
        );
        throw new Error("ROLLBACK");
      })
      .catch((e) => {
        if (e.message !== "ROLLBACK") throw e;
      });
    const afterRollback = await sql<{ count: string }>`
      select count(*) as count from public.storage_cleanup_jobs
    `.execute(db);
    assert(Number(afterRollback.rows[0].count) === 0, "rolled-back enqueue persists nothing");

    console.log("seed: three pending jobs across two buckets");
    await enqueueStorageCleanup(
      db,
      [
        { bucket: "room-photos", path: "orders/o1/rooms/r1/a.jpg" },
        { bucket: "room-photos", path: "orders/o1/rooms/r1/b.jpg" },
        { bucket: "manufacture-pos", path: "pos/o1/po.pdf" },
      ],
      { orderId: "00000000-0000-0000-0000-0000000000bb", context: "deleteOrder" },
    );
    const seeded = await db
      .selectFrom("storage_cleanup_jobs")
      .select("status")
      .execute();
    assert(
      seeded.length === 3 && seeded.every((r) => r.status === "pending"),
      "jobs land pending",
    );

    console.log("claim: two workers on separate connections cannot overlap");
    const dbA = connect();
    const dbB = connect();
    try {
      const [claimedA, claimedB] = await Promise.all([
        claimStorageCleanupJobs(dbA, { claimToken: "worker-a:1", limit: 10 }),
        claimStorageCleanupJobs(dbB, { claimToken: "worker-b:1", limit: 10 }),
      ]);
      const claimed = [...claimedA, ...claimedB];
      const ownerToken = new Map<string, string>([
        ...claimedA.map((j) => [j.id, "worker-a:1"] as const),
        ...claimedB.map((j) => [j.id, "worker-b:1"] as const),
      ]);
      const allIds = new Set(claimed.map((j) => j.id));
      const overlap = claimedA.filter((a) => claimedB.some((b) => b.id === a.id));
      assert(overlap.length === 0, "no job is claimed by both workers");
      assert(allIds.size === 3, "concurrent claims cover all three jobs");

      console.log("lease: a held lease blocks later claims");
      const blocked = await claimStorageCleanupJobs(dbA, { claimToken: "worker-a:2", limit: 10 });
      assert(blocked.length === 0, "no unclaimed work remains while leases hold");

      console.log("lease: a stale token cannot complete a live claim");
      const staleComplete = await markStorageCleanupJobsCompleted(
        dbA,
        claimed.map((j) => j.id),
        "worker-a:WRONG",
      );
      assert(staleComplete === 0, "wrong claim token completes nothing");

      console.log("crash recovery: expired lease is re-claimable");
      await sql`
        update public.storage_cleanup_jobs
        set lease_expires_at = now() - interval '1 second'
      `.execute(dbA);
      const reclaimed = await claimStorageCleanupJobs(dbA, { claimToken: "worker-c:1", limit: 10 });
      assert(reclaimed.length === 3, "expired leases are all re-claimable");
      const staleId = reclaimed[0].id;
      assert(ownerToken.has(staleId), "re-claimed row was claimed earlier this run");
      const staleToken = ownerToken.get(staleId) ?? "worker:gone";
      assert(staleToken !== "worker-c:1", "re-claimed row had a different earlier owner");
      const staleReclaim = await markStorageCleanupJobsCompleted(
        dbA,
        [staleId],
        staleToken,
      );
      assert(staleReclaim === 0, "pre-expiry worker cannot complete a re-claimed job");
      const staleFail = await markStorageCleanupAttemptFailed(
        dbA,
        reclaimed[0],
        staleToken,
        "too late",
      );
      assert(staleFail === "stale", "pre-expiry worker cannot fail a re-claimed job");

      console.log("complete: fresh token marks all three");
      const completed = await markStorageCleanupJobsCompleted(
        dbA,
        reclaimed.map((j) => j.id),
        "worker-c:1",
      );
      assert(completed === 3, "all three complete under the fresh token");
    } finally {
      await Promise.all([dbA.destroy(), dbB.destroy()]);
    }

    console.log("retry: failure backs off then exhausts at max_attempts");
    await enqueueStorageCleanup(
      db,
      [{ bucket: "customer-quotations", path: "quotes/q.pdf" }],
      { orderId: null, context: "verify-retry" },
    );
    const [job] = await claimStorageCleanupJobs(db, { claimToken: "worker-d:1", limit: 10 });
    const first = await markStorageCleanupAttemptFailed(db, job, "worker-d:1", "storage timeout");
    assert(first === "retried", "first failure is a retry");
    const retryRow = await db
      .selectFrom("storage_cleanup_jobs")
      .select(["attempts", "status", "next_attempt_at", "last_error"])
      .where("id", "=", job.id)
      .executeTakeFirstOrThrow();
    assert(
      retryRow.attempts === 1 &&
        retryRow.status === "pending" &&
        retryRow.last_error === "storage timeout",
      "attempts/last_error recorded",
    );
    assert(
      retryRow.next_attempt_at.getTime() > Date.now(),
      "next_attempt_at is in the future",
    );
    await sql`
      update public.storage_cleanup_jobs
      set attempts = max_attempts - 1, next_attempt_at = now() - interval '1 second'
      where id = ${job.id}::uuid
    `.execute(db);
    const [job2] = await claimStorageCleanupJobs(db, { claimToken: "worker-d:2", limit: 10 });
    const last = await markStorageCleanupAttemptFailed(db, job2, "worker-d:2", "permanent failure");
    assert(last === "failed", "final attempt is terminal");
    const dead = await db
      .selectFrom("storage_cleanup_jobs")
      .select("status")
      .where("id", "=", job.id)
      .executeTakeFirstOrThrow();
    assert(dead.status === "failed", "exhausted job is observable as 'failed'");

    console.log("security: RLS enabled, no public grants");
    const rls = await sql<{ relrowsecurity: boolean }>`
      select relrowsecurity from pg_class
      where oid = 'public.storage_cleanup_jobs'::regclass
    `.execute(db);
    assert(rls.rows[0].relrowsecurity === true, "row level security enabled");
    const grants = await sql<{ grantee: string }>`
      select grantee from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'storage_cleanup_jobs'
        and grantee in ('anon', 'authenticated')
    `.execute(db);
    assert(grants.rows.length === 0, "anon/authenticated hold no privileges");

    console.log("locking: an FK insert waits on the locked parent, then fails after delete");
    // The mechanism deleteOrder relies on: FOR UPDATE on the parent blocks a
    // child's FOR KEY SHARE check; when the delete commits the insert fails
    // the FK instead of orphaning a file. Synthetic tables — the disposable
    // cluster has no orders/room_photos.
    await sql`create table if not exists verify_parent (id uuid primary key)`.execute(db);
    await sql`
      create table if not exists verify_child (
        id uuid primary key,
        parent_id uuid not null references verify_parent (id) on delete cascade
      )
    `.execute(db);
    await sql`delete from verify_child`.execute(db);
    await sql`delete from verify_parent`.execute(db);
    const parentId = "00000000-0000-0000-0000-0000000000dd";
    await sql`insert into verify_parent (id) values (${parentId}::uuid)`.execute(db);

    const dbLock = connect();
    const dbInsert = connect();
    let childOutcome: Promise<string> = Promise.resolve("unset");
    try {
      await dbLock.transaction().execute(async (trx) => {
        await sql`select id from verify_parent where id = ${parentId}::uuid for update`.execute(trx);
        childOutcome = sql`
          insert into verify_child (id, parent_id)
          values (gen_random_uuid(), ${parentId}::uuid)
        `
          .execute(dbInsert)
          .then(() => "inserted")
          .catch(() => "failed");
        // Give the blocked insert time to reach the FOR KEY SHARE wait.
        await new Promise((resolve) => setTimeout(resolve, 500));
        await sql`delete from verify_parent where id = ${parentId}::uuid`.execute(trx);
      });
      const outcome = await childOutcome;
      assert(outcome === "failed", "child insert blocked on a locked parent fails after the delete commits");
    } finally {
      await sql`drop table if exists verify_child, verify_parent`.execute(db).catch(() => {});
      await Promise.all([dbLock.destroy(), dbInsert.destroy()]);
    }

    console.log("down(): migrations revert cleanly, then re-applied for codegen");
    await rlsMigration.down(db as unknown as Kysely<unknown>);
    await jobsMigration.down(db as unknown as Kysely<unknown>);
    const dropped = await sql<{ name: string | null }>`
      select to_regclass('public.storage_cleanup_jobs') as name
    `.execute(db);
    assert(dropped.rows[0].name === null, "table dropped by down()");
    await jobsMigration.up(db as unknown as Kysely<unknown>);
    await rlsMigration.up(db as unknown as Kysely<unknown>);
    const restored = await sql<{ name: string | null }>`
      select to_regclass('public.storage_cleanup_jobs') as name
    `.execute(db);
    assert(restored.rows[0].name !== null, "migrations re-apply after down()");

    console.log("\nstorage_cleanup_jobs outbox: all checks passed");
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
