# Storage cleanup outbox

Deleting an order used to sweep four Supabase Storage buckets inline after the
database commit. A slow bucket held the admin's `Deleting…` spinner hostage,
and if the process died between sweeps the remaining paths were lost — the DB
rows they came from were already gone.

Now `deleteOrder` inserts one `storage_cleanup_jobs` row per captured Storage
path inside the same transaction that deletes the order, then redirects
immediately. A worker drains the queue: `FOR UPDATE SKIP LOCKED` claims, a
lease for crash recovery, bounded abortable `remove()` calls, and finite
backoff retries ending in an observable `failed` status.

## Rollout (order matters)

1. **Apply the migrations first.** Until `storage_cleanup_jobs` exists on the
   remote, the new code cannot run — deploy code only after
   `npm run db:migrate` succeeds:
   - `data/migrations/20261025120000_storage_cleanup_jobs.ts` (table + enum)
   - `data/migrations/20261025120100_storage_cleanup_jobs_rls.ts` (RLS/revoke)
2. Regenerate types. The table's row types live in the generated
   `src/lib/db/storage-cleanup-schema.ts`, produced by
   `npm run db:codegen:storage-cleanup` (kysely-codegen with
   `--include-pattern public.storage_cleanup_jobs`) — run it after applying
   the migration to refresh the file. A normal `npm run db:codegen` will also
   fold the table into `schema.ts`; both generated files can coexist
   harmlessly, so **no code edits are needed at deploy time** — the
   `StorageCleanupDB` merge in `src/lib/storage-cleanup/jobs.ts` is the
   supported workflow, not a stopgap.
3. Deploy the app. Deletions enqueue jobs; nothing processes them yet — that
   is safe, they wait pending.
4. **Enable the processor separately.** Run the worker as a second Railway
   service built from `Dockerfile.worker` with env `DATABASE_URL`,
   `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`. Optional:
   `STORAGE_CLEANUP_BATCH` (default 100), `STORAGE_CLEANUP_POLL_MS`
   (default 60000), `STORAGE_CLEANUP_WORKER_ID`. For a scheduled invocation
   instead of a long-running service, run
   `npx tsx scripts/storage-cleanup-worker.ts --once` on a cron.

Local run: `npm run storage:worker` (loop), `npm run storage:worker:once`,
`npm run storage:jobs` (status).

## Monitoring and retry

`npm run storage:jobs` prints counts by status, the oldest pending jobs
(with their claim tokens), and the most recent terminal failures. A `failed`
job means max_attempts were exhausted — check `last_error`, fix the cause
(Storage outage, missing env), then requeue it:

```sql
update public.storage_cleanup_jobs
set status = 'pending', attempts = 0, next_attempt_at = now(),
    claimed_by = null, lease_expires_at = null, last_error = null
where status = 'failed';
```

Removes are idempotent: re-deleting a file that is already gone is a success,
so requeued jobs converge without extra handling.

### Completed-row retention

Completed rows are audit trail, not queue. Nothing deletes them automatically
— prune periodically by hand when they stop being useful:

```sql
delete from public.storage_cleanup_jobs
where status = 'completed'
  and completed_at < now() - interval '30 days';
```

Only `completed` rows: `pending`/`failed` rows are live work and must never be
pruned by this statement.

## Verification

- Unit: `npx vitest run src/lib/storage-cleanup/jobs.test.ts src/lib/actions/orders-delete.test.ts`
- Disposable-cluster integration (claim fencing, lease expiry, atomicity,
  retry exhaustion, RLS, migration down/up):
  `node --import tsx scripts/setup-storage-cleanup-local.ts` then
  `node --import tsx scripts/verify-storage-cleanup-outbox.ts`
  (hard-guarded to `127.0.0.1:55439/postgres`).
