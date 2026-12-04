/**
 * Concurrency rehearsal for the catalogue lock pair — LOCAL FIXTURE ONLY.
 *
 * Proves the lock matrix the order-save guard and the reconcile command rely
 * on, on the disposable local database:
 *
 *   1. order-save SHARE lock   vs order-save SHARE lock   → compatible
 *      (two consultants saving orders never block each other)
 *   2. reconcile SHARE ROW EXCLUSIVE vs save SHARE        → blocks
 *      (an in-flight reconcile freezes validation until it commits)
 *   3. save SHARE vs reconcile SHARE ROW EXCLUSIVE        → blocks
 *      (an in-flight save freezes the reconcile until it commits)
 *   4. The advisory lock serialises two reconciles.
 *
 * Usage (orchestrator runs this — never against a remote URL):
 *   DATABASE_URL=postgresql://127.0.0.1:55439/drapeworks_priority_local \
 *     npx tsx scripts/test-catalogue-lock-concurrency.ts
 */
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";

const { Pool } = pg;

function connect(): Kysely<never> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const local = /^(postgres(ql)?):\/\/([^@/]+@)?(localhost|127\.0\.0\.1)(:|\/)/.test(url);
  if (!local) {
    throw new Error("Refusing to run: DATABASE_URL is not a loopback address");
  }
  return new Kysely<never>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: url, ssl: false, max: 4 }),
    }),
  });
}

type Verdict = "acquired" | "blocked" | "error";

// Attempt a lock under a short lock_timeout; classify the outcome.
async function tryLock(
  db: Kysely<never>,
  lockSql: string,
  timeoutMs = 1500,
): Promise<Verdict> {
  try {
    await db.transaction().execute(async (trx) => {
      await sql`set local lock_timeout = ${sql.lit(timeoutMs)}`.execute(trx);
      await sql.raw(lockSql).execute(trx);
    });
    return "acquired";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("lock timeout") || msg.includes("canceling statement")) {
      return "blocked";
    }
    console.error("   unexpected error:", msg);
    return "error";
  }
}

const SAVE_LOCK =
  "lock table public.curtain_types, public.curtain_series in share mode";
const RECONCILE_LOCK =
  "lock table public.curtain_types, public.curtain_series in share row exclusive mode";

async function main() {
  const db = connect();
  let failures = 0;
  const expect = (name: string, got: Verdict, want: Verdict) => {
    const ok = got === want;
    if (!ok) failures += 1;
    console.log(` ${ok ? "PASS" : "FAIL"}  ${name}: ${got} (want ${want})`);
  };

  console.log("1. Two concurrent saves (SHARE + SHARE) must coexist");
  {
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: false });
    await holder.connect();
    await holder.query("begin");
    await holder.query(SAVE_LOCK);
    const verdict = await tryLock(db, SAVE_LOCK);
    await holder.query("commit");
    await holder.end();
    expect("save while another save holds SHARE", verdict, "acquired");
  }

  console.log("2. Reconcile (SHARE ROW EXCLUSIVE) blocks a save (SHARE)");
  {
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: false });
    await holder.connect();
    await holder.query("begin");
    await holder.query(RECONCILE_LOCK);
    const verdict = await tryLock(db, SAVE_LOCK);
    await holder.query("commit");
    await holder.end();
    expect("save while reconcile holds the table", verdict, "blocked");
  }

  console.log("3. A save (SHARE) blocks the reconcile (SHARE ROW EXCLUSIVE)");
  {
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: false });
    await holder.connect();
    await holder.query("begin");
    await holder.query(SAVE_LOCK);
    const verdict = await tryLock(db, RECONCILE_LOCK);
    await holder.query("commit");
    await holder.end();
    expect("reconcile while a save holds SHARE", verdict, "blocked");
  }

  console.log("4. The advisory lock serialises two reconciles");
  {
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: false });
    await holder.connect();
    await holder.query("begin");
    await holder.query("select pg_advisory_xact_lock(hashtext('refresh-curtain-catalogue'))");
    const verdict = await tryLock(
      db,
      "select pg_advisory_xact_lock(hashtext('refresh-curtain-catalogue'))",
    );
    await holder.query("commit");
    await holder.end();
    expect("second reconcile while first holds advisory lock", verdict, "blocked");
  }

  await db.destroy();
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll lock-matrix checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
