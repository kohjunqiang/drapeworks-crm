// scripts/storage-cleanup-worker.ts
//
// Drains the storage_cleanup_jobs outbox: claims due rows (SKIP LOCKED +
// lease, so several replicas can run at once), deletes the Storage objects in
// one batched, abortable request per bucket, then marks each job completed /
// retried / terminally failed. No new order deletion is ever needed to retry
// — the queue persists the work and the poll picks it back up.
//
// Modes:
//   node --import tsx scripts/storage-cleanup-worker.ts            poll forever
//   node --import tsx scripts/storage-cleanup-worker.ts --once     drain one batch, exit
//   node --import tsx scripts/storage-cleanup-worker.ts --status   queue counts + failures, exit
//
// Env:
//   DATABASE_URL                    postgres connection (app role)
//   NEXT_PUBLIC_SUPABASE_URL        Supabase project URL
//   SUPABASE_SERVICE_ROLE_KEY       service-role key (never logged)
//   STORAGE_CLEANUP_WORKER_ID       claim identity (default hostname:pid)
//   STORAGE_CLEANUP_BATCH           rows per claim (default 100)
//   STORAGE_CLEANUP_POLL_MS         idle poll interval (default 60000)
//
// Deploy (Railway): a second service from this repo built with
//   Dockerfile.worker  →  CMD npx tsx scripts/storage-cleanup-worker.ts
// With `--once` it also fits a scheduled/cron invocation. It is deliberately
// a separate process: the Next standalone image ships neither scripts/ nor
// tsx, and in-app timers would die with the request lifecycle.

import "dotenv/config";
import { hostname } from "node:os";

import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";

import {
  createStorageRemover,
  processStorageCleanupJobs,
  storageCleanupJobSummary,
  type StorageCleanupDB,
} from "../src/lib/storage-cleanup/jobs";

const args = new Set(process.argv.slice(2));
const ONCE = args.has("--once");
const STATUS = args.has("--status");

// Localhost connections go without TLS; anything else keeps the default
// Supabase TLS behaviour. Parse the URL — a regex against the raw string
// mistakes userinfo for the hostname.
function sslFor(connectionString: string): false | { rejectUnauthorized: false } {
  try {
    const host = new URL(connectionString).hostname;
    if (host === "localhost" || host === "127.0.0.1") return false;
  } catch {
    // Unparseable: keep TLS on — the driver will surface the real error.
  }
  return { rejectUnauthorized: false };
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

let wakeSleep: (() => void) | null = null;
// Resolves early on SIGINT/SIGTERM so shutdown doesn't wait out a full poll.
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      wakeSleep = null;
      resolve();
    }, ms);
    wakeSleep = () => {
      clearTimeout(timer);
      wakeSleep = null;
      resolve();
    };
  });
}

async function printStatus(db: Kysely<StorageCleanupDB>) {
  const summary = await storageCleanupJobSummary(db);
  console.log("counts by status:");
  console.table(summary.counts);
  if (summary.pending.length) {
    console.log("oldest pending (up to 20):");
    console.table(summary.pending);
  }
  if (summary.failed.length) {
    console.log("terminally failed (up to 20 — retry by resetting status='pending', attempts=0):");
    console.table(summary.failed);
  }
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");

  const db = new Kysely<StorageCleanupDB>({
    dialect: new PostgresDialect({
      pool: new Pool({
        connectionString,
        max: 1,
        ssl: sslFor(connectionString),
        application_name: "drapeworks-crm-storage-cleanup",
      }),
    }),
  });

  try {
    if (STATUS) {
      await printStatus(db);
      return;
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceRoleKey) {
      throw new Error(
        "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required",
      );
    }
    const storage = createStorageRemover({ supabaseUrl, serviceRoleKey });

    const workerId =
      process.env.STORAGE_CLEANUP_WORKER_ID ?? `${hostname()}:${process.pid}`;
    // Bounds keep a typo from busy-looping the database or holding a lease
    // beyond the drain time of one claim.
    const limit = boundedInt(process.env.STORAGE_CLEANUP_BATCH, 100, 1, 100);
    const pollMs = boundedInt(process.env.STORAGE_CLEANUP_POLL_MS, 60_000, 1_000, 600_000);

    let stopping = false;
    const requestStop = () => {
      stopping = true;
      wakeSleep?.();
    };
    process.on("SIGINT", requestStop);
    process.on("SIGTERM", requestStop);

    console.log(
      `[storage-cleanup] worker ${workerId} started (batch=${limit}, poll=${pollMs}ms)`,
    );
    do {
      try {
        const summary = await processStorageCleanupJobs(db, storage, {
          workerId,
          limit,
        });
        if (summary.claimed > 0) {
          console.log(
            `[storage-cleanup] claimed=${summary.claimed} completed=${summary.completed} retried=${summary.retried} failed=${summary.failed} stale=${summary.stale}`,
          );
        }
        if (ONCE) break;
        // A full batch implies backlog — drain it before sleeping.
        if (summary.claimed < limit) await sleep(pollMs);
      } catch (error) {
        console.error(
          "[storage-cleanup] poll failed:",
          error instanceof Error ? error.message : error,
        );
        if (ONCE) {
          process.exitCode = 1;
          break;
        }
        await sleep(Math.min(pollMs, 30_000));
      }
    } while (!stopping);
    console.log("[storage-cleanup] worker stopped");
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
