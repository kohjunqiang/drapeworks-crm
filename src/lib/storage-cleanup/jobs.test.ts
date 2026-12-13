import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from "kysely";

import {
  claimStorageCleanupJobs,
  createStorageRemover,
  enqueueStorageCleanup,
  markStorageCleanupAttemptFailed,
  markStorageCleanupJobsCompleted,
  processStorageCleanupJobs,
  storageCleanupBackoffMs,
  type ClaimedCleanupJob,
  type StorageCleanupDB,
} from "./jobs";

// A real Kysely over a fake driver: queries compile to genuine Postgres SQL
// (so `for update skip locked`, lease predicates and parameter values are
// asserted for real) and results are fed from a queue.
const queries: CompiledQuery[] = [];
let results: { rows: unknown[] }[] = [];

const connection: DatabaseConnection = {
  executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
    queries.push(compiled);
    const rows = (results.shift()?.rows ?? []) as R[];
    return { rows, numAffectedRows: BigInt(rows.length) };
  },
  streamQuery: async function* () {
    throw new Error("streamQuery is not implemented in tests");
  },
};

const driver: Driver = {
  init: async () => {},
  acquireConnection: async () => connection,
  beginTransaction: async () => {},
  commitTransaction: async () => {},
  rollbackTransaction: async () => {},
  releaseConnection: async () => {},
  destroy: async () => {},
};

const db = new Kysely<StorageCleanupDB>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (d) => new PostgresIntrospector(d),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

const ORDER_ID = "11111111-2222-3333-4444-555555555555";

function claimed(overrides: Partial<ClaimedCleanupJob> = {}): ClaimedCleanupJob {
  return {
    id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    bucket: "room-photos",
    storage_path: "orders/o/a.jpg",
    attempts: 0,
    max_attempts: 10,
    ...overrides,
  };
}

beforeEach(() => {
  queries.length = 0;
  results = [];
});

describe("enqueueStorageCleanup", () => {
  it("inserts one pending row per path with the order recorded for audit only", async () => {
    await enqueueStorageCleanup(
      db,
      [
        { bucket: "room-photos", path: "orders/o/r1/a.jpg" },
        { bucket: "manufacture-pos", path: "pos/o/po.pdf" },
      ],
      { orderId: ORDER_ID, context: "deleteOrder" },
    );
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('insert into "storage_cleanup_jobs"');
    expect(queries[0].parameters).toEqual([
      "room-photos", "orders/o/r1/a.jpg", ORDER_ID, "deleteOrder",
      "manufacture-pos", "pos/o/po.pdf", ORDER_ID, "deleteOrder",
    ]);
  });

  it("issues no query at all for an empty path list", async () => {
    await enqueueStorageCleanup(db, [], { orderId: ORDER_ID, context: "deleteOrder" });
    expect(queries).toHaveLength(0);
  });
});

describe("claimStorageCleanupJobs", () => {
  it("claims pending due rows under a lease with skip-locked fencing", async () => {
    const job = claimed();
    results = [{ rows: [job] }];
    const now = new Date("2026-10-25T12:00:00Z");

    const rows = await claimStorageCleanupJobs(db, {
      claimToken: "w1:tok",
      limit: 25,
      leaseMs: 60_000,
      now,
    });

    expect(rows).toEqual([job]);
    expect(queries[0].sql).toContain("for update skip locked");
    expect(queries[0].sql).toContain("'pending'");
    expect(queries[0].sql).toContain("lease_expires_at");
    const params = queries[0].parameters;
    const paramTimes = params
      .filter((p): p is Date => p instanceof Date)
      .map((p) => p.getTime());
    expect(paramTimes).toContain(now.getTime());
    expect(paramTimes).toContain(now.getTime() + 60_000);
    expect(params).toContain("w1:tok");
    expect(params).toContain(25);
  });
});

describe("markStorageCleanupJobsCompleted", () => {
  it("completes only rows still held by the claim token", async () => {
    results = [{ rows: [{ id: "x" }, { id: "y" }] }];
    const count = await markStorageCleanupJobsCompleted(db, ["x", "y"], "w1:tok");
    expect(count).toBe(2);
    expect(queries[0].sql).toContain("claimed_by = $");
    expect(queries[0].parameters).toContain("w1:tok");
    expect(queries[0].parameters[2]).toEqual(["x", "y"]);
  });

  it("a stale token updates nothing (fresh lease survives)", async () => {
    results = [{ rows: [] }];
    expect(await markStorageCleanupJobsCompleted(db, ["x"], "stale-tok")).toBe(0);
  });

  it("short-circuits on an empty id list", async () => {
    expect(await markStorageCleanupJobsCompleted(db, [], "tok")).toBe(0);
    expect(queries).toHaveLength(0);
  });
});

describe("markStorageCleanupAttemptFailed", () => {
  it("schedules a bounded retry with the error recorded", async () => {
    results = [{ rows: [{ id: "job-1" }] }];
    const now = new Date("2026-10-25T12:00:00Z");
    const outcome = await markStorageCleanupAttemptFailed(
      db,
      claimed({ attempts: 1 }),
      "w1:tok",
      "storage timeout",
      { now, random: () => 0 },
    );
    expect(outcome).toBe("retried");
    const params = queries[0].parameters;
    expect(params).toContain("pending");
    expect(params).toContain(2);
    // attempt index 1 with no jitter: base 30s * 2 = 60s.
    const nextAttempt = params.find(
      (p): p is Date => p instanceof Date && p.getTime() === now.getTime() + 60_000,
    );
    expect(nextAttempt).toBeDefined();
    expect(params).toContain("storage timeout");
  });

  it("terminally fails at max_attempts", async () => {
    results = [{ rows: [{ id: "job-1" }] }];
    const outcome = await markStorageCleanupAttemptFailed(
      db,
      claimed({ attempts: 9, max_attempts: 10 }),
      "w1:tok",
      "still down",
    );
    expect(outcome).toBe("failed");
    expect(queries[0].parameters).toContain("failed");
    expect(queries[0].parameters).toContain(10);
  });

  it("reports 'stale' when the lease was taken over", async () => {
    results = [{ rows: [] }];
    expect(
      await markStorageCleanupAttemptFailed(db, claimed(), "old-tok", "x"),
    ).toBe("stale");
  });
});

describe("processStorageCleanupJobs", () => {
  const remover = (impl: (bucket: string, paths: string[]) => Promise<{ error: string | null }>) => ({
    remove: vi.fn(impl),
  });

  it("deletes each bucket in one call and completes claimed rows", async () => {
    const jobs = [
      claimed({ id: "a", bucket: "room-photos", storage_path: "p/1" }),
      claimed({ id: "b", bucket: "room-photos", storage_path: "p/2" }),
      claimed({ id: "c", bucket: "manufacture-pos", storage_path: "po/1" }),
    ];
    results = [{ rows: jobs }, { rows: [{ id: "a" }, { id: "b" }] }, { rows: [{ id: "c" }] }];
    const storage = remover(async () => ({ error: null }));

    const summary = await processStorageCleanupJobs(db, storage, { workerId: "w1" });

    expect(storage.remove).toHaveBeenCalledTimes(2);
    expect(storage.remove).toHaveBeenCalledWith("room-photos", ["p/1", "p/2"]);
    expect(storage.remove).toHaveBeenCalledWith("manufacture-pos", ["po/1"]);
    expect(summary).toEqual({ claimed: 3, completed: 3, retried: 0, failed: 0, stale: 0 });
  });

  it("retries a failed remove without losing the other buckets", async () => {
    const jobs = [
      claimed({ id: "a", bucket: "room-photos" }),
      claimed({ id: "b", bucket: "manufacture-pos" }),
    ];
    results = [
      { rows: jobs },
      { rows: [{ id: "a" }] },        // room-photos failure mark
      { rows: [{ id: "b" }] },        // manufacture-pos completion
    ];
    const storage = remover(async (bucket) =>
      bucket === "room-photos" ? { error: "http 503" } : { error: null },
    );

    const summary = await processStorageCleanupJobs(db, storage, { workerId: "w1" });
    expect(summary).toEqual({ claimed: 2, completed: 1, retried: 1, failed: 0, stale: 0 });
  });

  it("marks exhausted jobs failed instead of retrying forever", async () => {
    results = [
      { rows: [claimed({ id: "a", attempts: 9, max_attempts: 10 })] },
      { rows: [{ id: "a" }] },
    ];
    const storage = remover(async () => ({ error: "still down" }));
    const summary = await processStorageCleanupJobs(db, storage, { workerId: "w1" });
    expect(summary.failed).toBe(1);
  });

  it("treats removing an already-missing file as a completed job", async () => {
    // Storage remove() is idempotent: a path that no longer exists returns
    // success, so the job completes rather than churning on a ghost file.
    results = [{ rows: [claimed({ id: "a", storage_path: "gone.jpg" })] }, { rows: [{ id: "a" }] }];
    const storage = remover(async () => ({ error: null }));
    const summary = await processStorageCleanupJobs(db, storage, { workerId: "w1" });
    expect(storage.remove).toHaveBeenCalledWith("room-photos", ["gone.jpg"]);
    expect(summary.completed).toBe(1);
  });

  it("counts but ignores marks a re-claimed lease made stale", async () => {
    results = [{ rows: [claimed({ id: "a" })] }, { rows: [] }];
    const storage = remover(async () => ({ error: null }));
    const summary = await processStorageCleanupJobs(db, storage, { workerId: "w1" });
    expect(summary).toEqual({ claimed: 1, completed: 0, retried: 0, failed: 0, stale: 0 });
  });

  it("does nothing when the queue has no due work", async () => {
    results = [{ rows: [] }];
    const storage = remover(async () => ({ error: null }));
    const summary = await processStorageCleanupJobs(db, storage, { workerId: "w1" });
    expect(summary.claimed).toBe(0);
    expect(storage.remove).not.toHaveBeenCalled();
  });
});

describe("storageCleanupBackoffMs", () => {
  it("grows exponentially and stays capped with jitter", () => {
    expect(storageCleanupBackoffMs(0, () => 0)).toBe(30_000);
    expect(storageCleanupBackoffMs(1, () => 0)).toBe(60_000);
    expect(storageCleanupBackoffMs(2, () => 0)).toBe(120_000);
    expect(storageCleanupBackoffMs(20, () => 0)).toBe(15 * 60_000);
    expect(storageCleanupBackoffMs(20, () => 0.999)).toBeLessThan(15 * 60_000 + 30_000);
  });
});

describe("createStorageRemover", () => {
  it("threads an AbortSignal so a hung request is cancelled", async () => {
    let captured: AbortSignal | undefined;
    const remover = createStorageRemover({
      supabaseUrl: "https://example.supabase.co",
      serviceRoleKey: "key",
      timeoutMs: 25,
      fetchImpl: (_req, init) => {
        captured = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        });
      },
    });
    const result = await remover.remove("room-photos", ["a.jpg"]);
    expect(result.error).toMatch(/abort/i);
    expect(captured?.aborted).toBe(true);
  });

  it("turns even malformed config into an error string, never a throw", async () => {
    const remover = createStorageRemover({
      supabaseUrl: "",
      serviceRoleKey: "",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    const result = await remover.remove("room-photos", ["a.jpg"]);
    expect(result.error).toBeTruthy();
  });

  it("surfaces a storage failure as an error string, never a throw", async () => {
    const remover = createStorageRemover({
      supabaseUrl: "https://example.supabase.co",
      serviceRoleKey: "key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ statusCode: "500", error: "internal", message: "boom" }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        ),
    });
    const result = await remover.remove("room-photos", ["a.jpg"]);
    expect(result.error).toBeTruthy();
  });
});
