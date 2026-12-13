// Durable outbox for Supabase Storage deletion behind order removal.
//
// deleteOrder used to delete Storage objects inline after the database commit:
// four sequential bucket sweeps that a slow or unavailable bucket turned into
// a hung "Deleting…" spinner, with lost paths if the process died in between.
// Now the same transaction that deletes the order's rows also inserts one
// pending job per Storage object here, and the action redirects immediately.
// A worker (scripts/storage-cleanup-worker.ts) claims, removes and marks jobs.
//
// Deliberately NOT "use server" and NOT importing server-only modules: this
// file is shared between a Server Action (enqueue inside the order
// transaction) and the standalone tsx worker script.
//
// Concurrency contract:
//   - claiming is one UPDATE ... FOR UPDATE SKIP LOCKED, so parallel workers
//     can never take the same row;
//   - claimed_by holds a per-claim token (`workerId:uuid`). A worker whose
//     lease expired and was re-claimed by another worker finds 0 rows when it
//     completes — its stale token cannot overwrite the fresh lease;
//   - a crash leaves claimed rows whose lease_expires_at passes, after which
//     the next claim picks them up again. No new deletion is needed to retry.
//   - retries are finite: attempts >= max_attempts marks the job 'failed'
//     with last_error, which --status surfaces for the operator.

import { randomUUID } from "node:crypto";

import { sql, type Kysely, type Transaction } from "kysely";
import { createClient } from "@supabase/supabase-js";

import type { DB } from "@/lib/db/schema";
import type { StorageCleanupJobs } from "@/lib/db/storage-cleanup-schema";

// Until db:codegen folds storage_cleanup_jobs into schema.ts, the table's row
// type lives in the standalone storage-cleanup-schema.ts and is merged here.
export interface StorageCleanupDB extends DB {
  storage_cleanup_jobs: StorageCleanupJobs;
}

/** Rows claimed by one worker for processing. */
export type ClaimedCleanupJob = {
  id: string;
  bucket: string;
  storage_path: string;
  attempts: number;
  max_attempts: number;
};

/** Job shapes the action enqueues; one row per path. */
export type StorageCleanupJobInput = {
  bucket: string;
  path: string;
};

export const STORAGE_CLEANUP_DEFAULT_BATCH = 100;
/** A crashed worker's jobs are claimable again after this. */
export const STORAGE_CLEANUP_LEASE_MS = 120_000;
/** Ceiling for one Storage remove() call, including its HTTP round-trip. */
export const STORAGE_CLEANUP_REMOVE_TIMEOUT_MS = 15_000;

const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 15 * 60_000;

/**
 * Delay before the next attempt: 30s, 1m, 2m, 4m … capped at 15m, plus up to
 * 30s of jitter so a fleet of workers re-colliding on the same schedule does
 * not re-trigger the outage it is backing off from.
 */
export function storageCleanupBackoffMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const base = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
  return base + Math.floor(random() * BACKOFF_BASE_MS);
}

/**
 * Insert one pending job per Storage object, inside the caller's transaction.
 * This is what makes the outbox atomic with the order: a rolled-back delete
 * leaves no dangling jobs, and a committed one can never strand files.
 *
 * `orderId` is informational only — no FK, because the order row is deleted
 * in the very transaction that enqueues these rows.
 */
export async function enqueueStorageCleanup<D>(
  trx: Kysely<D> | Transaction<D>,
  jobs: StorageCleanupJobInput[],
  meta: { orderId: string | null; context: string },
): Promise<void> {
  if (jobs.length === 0) return;
  const dbx = trx as unknown as Kysely<StorageCleanupDB>;
  await dbx
    .insertInto("storage_cleanup_jobs")
    .values(
      jobs.map((job) => ({
        bucket: job.bucket,
        storage_path: job.path,
        order_id: meta.orderId,
        context: meta.context,
      })),
    )
    .execute();
}

/**
 * Atomically claim up to `limit` due jobs for `claimToken`. SKIP LOCKED makes
 * concurrent workers partition the queue; the lease makes a crash recoverable.
 */
export async function claimStorageCleanupJobs(
  db: Kysely<StorageCleanupDB>,
  input: {
    claimToken: string;
    limit?: number;
    leaseMs?: number;
    now?: Date;
  },
): Promise<ClaimedCleanupJob[]> {
  const now = input.now ?? new Date();
  const leaseUntil = new Date(
    now.getTime() + (input.leaseMs ?? STORAGE_CLEANUP_LEASE_MS),
  );
  const limit = input.limit ?? STORAGE_CLEANUP_DEFAULT_BATCH;
  const result = await sql<ClaimedCleanupJob>`
    with due as (
      select id from public.storage_cleanup_jobs
      where status = 'pending'
        and next_attempt_at <= ${now}
        and (lease_expires_at is null or lease_expires_at <= ${now})
      order by next_attempt_at, id
      limit ${limit}
      for update skip locked
    )
    update public.storage_cleanup_jobs as j
    set claimed_by = ${input.claimToken}, lease_expires_at = ${leaseUntil}
    from due
    where j.id = due.id
    returning j.id, j.bucket, j.storage_path, j.attempts, j.max_attempts
  `.execute(db);
  return result.rows;
}

/**
 * Mark jobs done — but only rows still held by `claimToken`. A stale worker
 * whose lease was re-claimed updates 0 rows rather than clobbering the fresh
 * claim. Storage remove() is idempotent, so the fresh claim's retry of a
 * file already deleted is a no-op success.
 */
export async function markStorageCleanupJobsCompleted(
  db: Kysely<StorageCleanupDB>,
  ids: string[],
  claimToken: string,
  now: Date = new Date(),
): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await sql<{ id: string }>`
    update public.storage_cleanup_jobs
    set status = 'completed', completed_at = ${now},
        claimed_by = null, lease_expires_at = null
    where claimed_by = ${claimToken} and id = any(${ids}::uuid[])
    returning id
  `.execute(db);
  return result.rows.length;
}

export type CleanupAttemptOutcome = "retried" | "failed" | "stale";

/**
 * Record a failed attempt: release the claim, bump attempts, and schedule the
 * next try with backoff. At max_attempts the job becomes terminally 'failed'
 * (observable via --status) instead of retrying forever. A stale claim token
 * updates nothing and reports "stale".
 */
export async function markStorageCleanupAttemptFailed(
  db: Kysely<StorageCleanupDB>,
  job: ClaimedCleanupJob,
  claimToken: string,
  message: string,
  input: { now?: Date; random?: () => number } = {},
): Promise<CleanupAttemptOutcome> {
  const now = input.now ?? new Date();
  const attempts = job.attempts + 1;
  const exhausted = attempts >= job.max_attempts;
  const nextAttemptAt = new Date(
    now.getTime() + storageCleanupBackoffMs(job.attempts, input.random),
  );
  const result = await sql<{ id: string }>`
    update public.storage_cleanup_jobs
    set status = ${exhausted ? "failed" : "pending"},
        attempts = ${attempts},
        next_attempt_at = ${nextAttemptAt},
        last_error = ${message.slice(0, 500)},
        claimed_by = null,
        lease_expires_at = null
    where id = ${job.id}::uuid and claimed_by = ${claimToken}
    returning id
  `.execute(db);
  if (result.rows.length === 0) return "stale";
  return exhausted ? "failed" : "retried";
}

/** One bounded Storage deletion. Implementations must never throw. */
export type StorageRemover = {
  remove(bucket: string, paths: string[]): Promise<{ error: string | null }>;
};

/**
 * The production remover: a per-call Supabase service-role client whose fetch
 * carries an AbortSignal, so a hung Storage endpoint is cancelled — not just
 * abandoned — after `timeoutMs`. The service role is required because bucket
 * deletes as `authenticated` hold no grants (see rules/data/rls.md). Secrets
 * stay in env vars; only error messages are surfaced upward.
 */
export function createStorageRemover(input: {
  supabaseUrl: string;
  serviceRoleKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): StorageRemover {
  return {
    async remove(bucket, paths) {
      // Everything inside try: a malformed URL/key must surface as a bounded
      // error per attempt — never a throw that strands claimed jobs on lease
      // expiry without recording the failure.
      try {
        const signal = AbortSignal.timeout(
          input.timeoutMs ?? STORAGE_CLEANUP_REMOVE_TIMEOUT_MS,
        );
        const base = input.fetchImpl ?? fetch;
        const client = createClient(input.supabaseUrl, input.serviceRoleKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { fetch: (req, init) => base(req, { ...init, signal }) },
        });
        const { error } = await client.storage.from(bucket).remove(paths);
        return { error: error ? error.message : null };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { error: message.slice(0, 300) };
      }
    },
  };
}

export type CleanupRunSummary = {
  claimed: number;
  completed: number;
  retried: number;
  failed: number;
  stale: number;
};

/**
 * One worker tick: claim a batch, group by bucket, remove each group with one
 * Storage call, then mark every row. Buckets are processed sequentially — at
 * this workload a batch of a hundred rows is a handful of requests, and
 * serial keeps each failure attributable to exactly its bucket's jobs.
 */
export async function processStorageCleanupJobs(
  db: Kysely<StorageCleanupDB>,
  storage: StorageRemover,
  input: {
    workerId: string;
    limit?: number;
    leaseMs?: number;
    now?: Date;
    claimToken?: string;
  },
): Promise<CleanupRunSummary> {
  const claimToken = input.claimToken ?? `${input.workerId}:${randomUUID()}`;
  const jobs = await claimStorageCleanupJobs(db, {
    claimToken,
    limit: input.limit,
    leaseMs: input.leaseMs,
    now: input.now,
  });
  const summary: CleanupRunSummary = {
    claimed: jobs.length,
    completed: 0,
    retried: 0,
    failed: 0,
    stale: 0,
  };

  const byBucket = new Map<string, ClaimedCleanupJob[]>();
  for (const job of jobs) {
    const group = byBucket.get(job.bucket);
    if (group) group.push(job);
    else byBucket.set(job.bucket, [job]);
  }

  for (const [bucket, group] of byBucket) {
    const result = await storage.remove(
      bucket,
      group.map((job) => job.storage_path),
    );
    if (result.error === null) {
      summary.completed += await markStorageCleanupJobsCompleted(
        db,
        group.map((job) => job.id),
        claimToken,
      );
      continue;
    }
    for (const job of group) {
      const outcome = await markStorageCleanupAttemptFailed(
        db,
        job,
        claimToken,
        result.error,
        { now: input.now },
      );
      if (outcome === "stale") summary.stale += 1;
      else summary[outcome] += 1;
    }
  }
  return summary;
}

/** Queue state for `worker --status`: counts by status plus the failures an
 * operator actually needs to act on. */
export async function storageCleanupJobSummary(db: Kysely<StorageCleanupDB>): Promise<{
  counts: { status: string; count: number }[];
  pending: {
    id: string;
    bucket: string;
    storage_path: string;
    attempts: number;
    next_attempt_at: Date;
    claimed_by: string | null;
  }[];
  failed: {
    id: string;
    bucket: string;
    storage_path: string;
    attempts: number;
    last_error: string | null;
    updated_at: Date;
  }[];
}> {
  const counts = await sql<{ status: string; count: number }>`
    select status, count(*)::int as count
    from public.storage_cleanup_jobs
    group by status
    order by status
  `.execute(db);
  const pending = await sql<{
    id: string;
    bucket: string;
    storage_path: string;
    attempts: number;
    next_attempt_at: Date;
    claimed_by: string | null;
  }>`
    select id, bucket, storage_path, attempts, next_attempt_at, claimed_by
    from public.storage_cleanup_jobs
    where status = 'pending'
    order by next_attempt_at
    limit 20
  `.execute(db);
  const failed = await sql<{
    id: string;
    bucket: string;
    storage_path: string;
    attempts: number;
    last_error: string | null;
    updated_at: Date;
  }>`
    select id, bucket, storage_path, attempts, last_error, updated_at
    from public.storage_cleanup_jobs
    where status = 'failed'
    order by updated_at desc
    limit 20
  `.execute(db);
  return { counts: counts.rows, pending: pending.rows, failed: failed.rows };
}
