import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  redirect: vi.fn(),
  selectFrom: vi.fn(),
  transaction: vi.fn(),
  adminClient: vi.fn(),
  isCalendarConfigured: vi.fn(),
  deleteEvent: vi.fn(),
  syncFulfilmentArrangement: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: mocks.requireRole,
  requireSession: vi.fn(),
}));
vi.mock("@/lib/db/kysely", () => ({
  db: {
    selectFrom: mocks.selectFrom,
    transaction: mocks.transaction,
    getExecutor: () => rawExecutor,
  },
}));
// Deletion must never reach Storage inline: making the client throw proves it.
vi.mock("@/lib/supabase/admin", () => ({
  adminClient: mocks.adminClient,
}));
vi.mock("@/lib/calendar/google", () => ({
  deleteEvent: mocks.deleteEvent,
  isCalendarConfigured: mocks.isCalendarConfigured,
}));
vi.mock("@/lib/calendar/fulfilment-sync", () => ({
  syncFulfilmentArrangement: mocks.syncFulfilmentArrangement,
}));
vi.mock("@/lib/actions/order-shared", () => ({
  PHOTO_BUCKET: "room-photos",
  WINDOW_PHOTO_BUCKET: "window-photos",
  cloneTemplateRoomPhotos: vi.fn(),
  cloneTemplateWindowPhotos: vi.fn(),
  collectDroppedWindowPhotoPaths: vi.fn(),
  collectOrphanWindowPhotoPaths: vi.fn(),
  stampQuoteBaseline: vi.fn(),
  sweepPhotoStorage: vi.fn(),
  sweepWindowPhotoStorage: vi.fn(),
}));
vi.mock("@/lib/db/completion-photos", () => ({
  COMPLETION_PHOTO_BUCKET: "completion-photos",
}));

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

import { deleteOrder } from "./orders";
import { primaryOrderIdentifier } from "@/lib/orders/reference";

// The delete path issues a real `sql` tag for the transaction-local
// set_config opt-in. A plain fake executor has no transformQuery, so the
// fake transaction delegates raw SQL to a genuine Kysely executor backed by
// a fake driver — the query compiles to real Postgres and lands in `queries`.
const queries: CompiledQuery[] = [];

const connection: DatabaseConnection = {
  executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
    queries.push(compiled);
    return { rows: [] as R[] };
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

const rawExecutor = new Kysely<Record<string, never>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (d) => new PostgresIntrospector(d),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
}).getExecutor();

const orderId = "a31fd642-0fe2-4066-9762-880b0e023471";
const DISPLAY_ID = "D-1001";

type Rows = Record<string, unknown[]>;
type CallLog = { op: string; table: string; values?: unknown }[];

function quotationRow(overrides: Record<string, unknown> = {}) {
  return {
    pdf_storage_path: "quotes/q1.pdf",
    status: "draft",
    sync_claim_token: null,
    zoho_estimate_id: null,
    zoho_invoice_id: null,
    invoice_sync_state: "synced",
    zoho_payment_id: null,
    payment_sync_state: "synced",
    ...overrides,
  };
}

function setupDb(opts: {
  photos?: { storage_path: string }[];
  windowPhotos?: { storage_path: string }[];
  completionPhotos?: { storage_path: string }[];
  purchaseOrders?: { storage_path: string }[];
  quotations?: Record<string, unknown>[];
  arrangement?: { id: string; google_event_id: string | null } | null;
  trxRows?: Rows;
  failOnDelete?: string;
  failOnInsert?: string;
} = {}) {
  const callLog: CallLog = [];
  const inserted: Record<string, unknown[]> = {};

  const rows: Rows = {
    orders: [{ id: orderId, display_id: DISPLAY_ID, order_reference: null }],
    room_photos: opts.photos ?? [],
    window_photos: opts.windowPhotos ?? [],
    order_completion_photos: opts.completionPhotos ?? [],
    manufacture_pos: opts.purchaseOrders ?? [],
    order_quotations: opts.quotations ?? [],
    fulfilment_arrangements: opts.arrangement ? [opts.arrangement] : [],
  };
  // What the locked, in-transaction snapshot sees. Defaults to the preflight
  // rows; a test can diverge them to simulate rows committed between the
  // preflight read and the row locks.
  const trxRows: Rows = { ...rows, ...opts.trxRows };

  mocks.selectFrom.mockImplementation((table: string) => {
    const chain: Record<string, unknown> = {
      innerJoin: () => chain,
      select: () => chain,
      where: () => chain,
      executeTakeFirst: async () => rows[table]?.[0],
      execute: async () => rows[table] ?? [],
    };
    return chain;
  });

  const trx = {
    selectFrom: (table: string) => {
      const chain: Record<string, unknown> = {
        innerJoin: () => chain,
        select: () => chain,
        where: () => chain,
        forUpdate: () => chain,
        executeTakeFirst: async () => {
          callLog.push({ op: "select", table });
          return trxRows[table]?.[0];
        },
        execute: async () => {
          callLog.push({ op: "select", table });
          return trxRows[table] ?? [];
        },
      };
      return chain;
    },
    deleteFrom: (table: string) => ({
      where: () => ({
        where: () => ({ execute: async () => [] }),
        execute: async () => {
          callLog.push({ op: "delete", table });
          if (opts.failOnDelete === table) throw new Error(`${table} delete failed`);
          return [];
        },
      }),
    }),
    insertInto: (table: string) => ({
      values: (values: unknown[]) => ({
        execute: async () => {
          callLog.push({ op: "insert", table, values });
          inserted[table] = values;
          if (opts.failOnInsert === table) throw new Error(`${table} insert failed`);
          return [];
        },
      }),
    }),
    getExecutor() {
      return rawExecutor;
    },
  };

  mocks.transaction.mockReturnValue({
    execute: async (callback: (tx: typeof trx) => unknown) => callback(trx),
  });

  return { callLog, inserted };
}

function jobRows(inserted: Record<string, unknown[]>) {
  return (inserted["storage_cleanup_jobs"] ?? []) as {
    bucket: string;
    storage_path: string;
    order_id: string;
    context: string;
  }[];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "admin" } });
  mocks.redirect.mockImplementation(() => {
    throw new Error("NEXT_REDIRECT");
  });
  mocks.isCalendarConfigured.mockReturnValue(true);
  mocks.syncFulfilmentArrangement.mockResolvedValue({ ok: true });
  mocks.adminClient.mockImplementation(() => {
    throw new Error("adminClient must not be called during deleteOrder");
  });
  queries.length = 0;
});

describe("deleteOrder storage outbox", () => {
  it("enqueues all five bucket families in the delete transaction, then redirects", async () => {
    const { callLog, inserted } = setupDb({
      photos: [{ storage_path: "p1.jpg" }, { storage_path: "p2.jpg" }],
      windowPhotos: [{ storage_path: "w1.jpg" }],
      completionPhotos: [{ storage_path: "c1.jpg" }],
      purchaseOrders: [{ storage_path: "po1.pdf" }],
      quotations: [quotationRow()],
    });

    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(mocks.redirect).toHaveBeenCalledWith("/orders");
    expect(mocks.adminClient).not.toHaveBeenCalled();
    expect(jobRows(inserted)).toEqual([
      { bucket: "room-photos", storage_path: "p1.jpg", order_id: orderId, context: "deleteOrder" },
      { bucket: "room-photos", storage_path: "p2.jpg", order_id: orderId, context: "deleteOrder" },
      { bucket: "window-photos", storage_path: "w1.jpg", order_id: orderId, context: "deleteOrder" },
      { bucket: "completion-photos", storage_path: "c1.jpg", order_id: orderId, context: "deleteOrder" },
      { bucket: "manufacture-pos", storage_path: "po1.pdf", order_id: orderId, context: "deleteOrder" },
      { bucket: "customer-quotations", storage_path: "quotes/q1.pdf", order_id: orderId, context: "deleteOrder" },
    ]);
    // Jobs are committed atomically WITH the order row's delete — and every
    // path family was captured under the row locks first.
    expect(callLog.map((c) => `${c.op}:${c.table}`)).toEqual([
      "select:orders",
      "select:rooms",
      "select:windows",
      "select:room_photos",
      "select:window_photos",
      "select:order_completion_photos",
      "select:manufacture_pos",
      "select:order_quotations",
      "select:order_quotations",
      "delete:orders",
      "insert:storage_cleanup_jobs",
    ]);
  });

  it("captures paths committed between the preflight read and the row locks", async () => {
    // The race this change closes: confirmRoomPhotoUpload committed photo p2
    // AFTER the delete began but before the rooms lock — it must be swept too.
    const { inserted } = setupDb({
      trxRows: {
        room_photos: [{ storage_path: "p1.jpg" }, { storage_path: "p2.jpg" }],
      },
    });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(jobRows(inserted).map((j) => j.storage_path)).toEqual(["p1.jpg", "p2.jpg"]);
  });

  it("revalidates the Zoho gate against the locked rows, not the preflight read", async () => {
    const { callLog } = setupDb({
      trxRows: { order_quotations: [quotationRow({ zoho_invoice_id: "INV-9" })] },
    });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow(/Zoho/);
    // The lock happened, the revalidation stopped the delete — nothing wrote.
    expect(callLog.map((c) => c.op)).not.toContain("delete");
    expect(callLog.map((c) => c.op)).not.toContain("insert");
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it("redirects with no jobs when the order owns no files", async () => {
    const { inserted } = setupDb();
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.redirect).toHaveBeenCalledWith("/orders");
    expect(inserted["storage_cleanup_jobs"]).toBeUndefined();
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it("propagates a job-enqueue failure as a transaction rollback — nothing commits, nothing is swept", async () => {
    const { callLog } = setupDb({
      photos: [{ storage_path: "p1.jpg" }],
      failOnInsert: "storage_cleanup_jobs",
    });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("storage_cleanup_jobs insert failed");
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.adminClient).not.toHaveBeenCalled();
    // The order delete ran first inside the transaction — in Postgres a thrown
    // enqueue rolls it back too, so no orphan order-less files are queued.
    expect(callLog.map((c) => `${c.op}:${c.table}`).filter((e) => !e.startsWith("select:"))).toEqual([
      "delete:orders",
      "insert:storage_cleanup_jobs",
    ]);
  });

  it("recovers the Calendar event when the enqueue rolls the delete back", async () => {
    setupDb({
      arrangement: { id: "arr-1", google_event_id: "evt-1" },
      photos: [{ storage_path: "p1.jpg" }],
      failOnInsert: "storage_cleanup_jobs",
    });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("storage_cleanup_jobs insert failed");
    expect(mocks.syncFulfilmentArrangement).toHaveBeenCalledWith("arr-1");
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it("recovers the Calendar event and enqueues nothing when the order delete fails", async () => {
    const { inserted } = setupDb({
      arrangement: { id: "arr-1", google_event_id: "evt-1" },
      photos: [{ storage_path: "p1.jpg" }],
      failOnDelete: "orders",
    });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("orders delete failed");
    expect(mocks.syncFulfilmentArrangement).toHaveBeenCalledWith("arr-1");
    expect(inserted["storage_cleanup_jobs"]).toBeUndefined();
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it("redirects without ever awaiting Storage — a hanging remove cannot hold the action", async () => {
    const { inserted } = setupDb({ photos: [{ storage_path: "p1.jpg" }] });
    // Prove the negative: even if reached, this remove never resolves, yet the
    // action below still lands on its redirect.
    const hangingRemove = vi.fn(() => new Promise(() => {}));
    mocks.adminClient.mockImplementation(() => ({
      storage: { from: () => ({ remove: hangingRemove }) },
    }));
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.redirect).toHaveBeenCalledWith("/orders");
    expect(hangingRemove).not.toHaveBeenCalled();
    expect(jobRows(inserted)).toHaveLength(1);
  });

  it("keeps every safety gate ahead of the transaction", async () => {
    mocks.requireRole.mockRejectedValue(new Error("Forbidden"));
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("Forbidden");
    expect(mocks.transaction).not.toHaveBeenCalled();

    mocks.requireRole.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "admin" } });
    setupDb();
    await expect(
      deleteOrder({ orderId, confirmIdentifier: "wrong" }),
    ).rejects.toThrow(`Type ${DISPLAY_ID} exactly to confirm deletion`);
    expect(mocks.transaction).not.toHaveBeenCalled();

    setupDb({ quotations: [quotationRow({ zoho_invoice_id: "INV-1" })] });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow(/Zoho/);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses to delete a booked order while Calendar is unreachable", async () => {
    mocks.isCalendarConfigured.mockReturnValue(false);
    setupDb({ arrangement: { id: "arr-1", google_event_id: "evt-1" } });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow(/installation booking/);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.deleteEvent).not.toHaveBeenCalled();
  });

  it("still removes the Calendar events before committing the order delete", async () => {
    const { inserted } = setupDb({
      arrangement: { id: "arr-1", google_event_id: "evt-1" },
      photos: [{ storage_path: "p1.jpg" }],
    });
    await expect(
      deleteOrder({ orderId, confirmIdentifier: DISPLAY_ID }),
    ).rejects.toThrow("NEXT_REDIRECT");
    // Both the stored event id and the deterministic one are deleted.
    expect(mocks.deleteEvent).toHaveBeenCalledTimes(2);
    expect(mocks.deleteEvent).toHaveBeenCalledWith("evt-1");
    expect(jobRows(inserted)).toHaveLength(1);
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it("identifier confirmation uses the primary order identifier", async () => {
    const { inserted } = setupDb({
      photos: [{ storage_path: "p1.jpg" }],
    });
    const identifier = primaryOrderIdentifier(null, DISPLAY_ID);
    await expect(
      deleteOrder({ orderId, confirmIdentifier: identifier }),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(jobRows(inserted)).toHaveLength(1);
  });
});
