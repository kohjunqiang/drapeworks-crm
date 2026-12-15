import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  loadManufactureLines: vi.fn(),
  loadAllowanceBook: vi.fn(),
  loadMeshDrawRules: vi.fn(),
  materializeShipmentManifest: vi.fn(),
  generateOrderPos: vi.fn(),
  loadPoInput: vi.fn(),
  loadMeshPoInput: vi.fn(),
  buildPos: vi.fn(),
  buildMeshPos: vi.fn(),
  renderPo: vi.fn(),
  adminClient: vi.fn(),
  storageUpload: vi.fn(),
  storageRemove: vi.fn(),
  dbOrder: undefined as Record<string, unknown> | undefined,
  dbRows: {} as Record<string, Record<string, unknown>[]>,
  orderStage: "order",
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: mocks.requireRole,
  requireSession: vi.fn(),
}));
// Phase 18 visibility: an ops session reads the job's stage before acting.
vi.mock("@/lib/db/kysely", () => ({ db: {
  transaction: mocks.transaction,
  selectFrom: (table: string) => {
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.selectAll = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => chain;
    chain.executeTakeFirst = async () =>
      table === "orders"
        ? { ...(mocks.dbOrder ?? {}), stage: mocks.orderStage }
        : mocks.dbRows[table]?.[0];
    chain.execute = async () => mocks.dbRows[table] ?? [];
    return chain;
  },
} }));
vi.mock("@/lib/manufacture/load", () => ({
  loadManufactureLines: mocks.loadManufactureLines,
  loadAllowanceBook: mocks.loadAllowanceBook,
}));
vi.mock("@/lib/db/mesh-catalogue", () => ({
  loadMeshDrawRules: mocks.loadMeshDrawRules,
}));
vi.mock("@/lib/db/window-addons", () => ({ loadWindowCalcAddons: vi.fn() }));
vi.mock("@/lib/logistics/load", () => ({
  materializeShipmentManifest: mocks.materializeShipmentManifest,
}));
vi.mock("@/lib/po/load", () => ({
  loadPoInput: mocks.loadPoInput,
  loadMeshPoInput: mocks.loadMeshPoInput,
}));
vi.mock("@/lib/po/build", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/po/build")>()),
  buildPos: mocks.buildPos,
}));
vi.mock("@/lib/po/mesh-build", () => ({ buildMeshPos: mocks.buildMeshPos }));
vi.mock("@/lib/po/render", () => ({ renderPo: mocks.renderPo }));
vi.mock("@/lib/supabase/admin", () => ({ adminClient: mocks.adminClient }));
vi.mock("./procurement", () => ({ generateOrderPos: mocks.generateOrderPos }));

import type { ManufactureLine } from "@/lib/manufacture/load";
import {
  amendManufactureMeasurements,
  confirmManufactureMeasurements,
  markOrderSentToVendor,
} from "./manufacture";

const orderId = "a31fd642-0fe2-4066-9762-880b0e023471";
const windowId1 = "11111111-1111-4111-8111-111111111111";
const windowId2 = "22222222-2222-4222-8222-222222222222";
const panelId = "33333333-3333-4333-8333-333333333333";
const meshPoIdA = "44444444-4444-4444-8444-444444444444";
const meshPoIdB = "55555555-5555-4555-8555-555555555555";
const meshPoIdVendor2 = "66666666-6666-4666-8666-666666666666";
const blindPoId = "77777777-7777-4777-8777-777777777777";
const meshPoBeforeAmendId = "88888888-8888-4888-8888-888888888888";

type Where = [string, string, unknown];

type RecordedConflict = {
  column?: string;
  predicate?: Where;
  set?: Record<string, unknown>;
};

type RecordedInsert = {
  kind: "insert";
  table: string;
  values: unknown;
  conflict: RecordedConflict;
};

type RecordedUpdate = {
  kind: "update";
  table: string;
  set: Record<string, unknown>;
  wheres: Where[];
};

type Write = RecordedInsert | RecordedUpdate;

type ManufacturePoRow = {
  id: string;
  category: "day" | "night" | "blind" | "mesh" | null;
  superseded_at?: Date | null;
};

function setupOrder(
  currentStatus = "deposit_received",
  measurements: Record<string, unknown>[] = [],
  paymentLedger?: { payment_state: string | null; claim_token: string | null; claim_kind: string | null },
  options: {
    productLine?: "curtain" | "blind" | "mesh";
    meshPoEnabled?: boolean;
    manufacturePos?: ManufacturePoRow[];
  } = {},
) {
  const writes: Write[] = [];
  const lockedTables: string[] = [];
  const trx = {
    selectFrom: (table: string) => {
      const wheres: Where[] = [];
      const chain: Record<string, unknown> = {
        select: () => chain,
        where: (lhs: string, op: string, rhs: unknown) => {
          wheres.push([lhs, op, rhs]);
          return chain;
        },
        forUpdate: () => {
          lockedTables.push(table);
          return chain;
        },
        executeTakeFirst: async () =>
          table === "orders"
            ? {
                current_status: currentStatus,
                product_line: options.productLine ?? "curtain",
                mesh_po_enabled: options.meshPoEnabled ?? false,
              }
            : table === "order_invoice_ledger"
              ? paymentLedger ?? undefined
              : undefined,
        execute: async () => {
          if (table === "manufacture_measurements") return measurements;
          if (table === "manufacture_pos") {
            return (options.manufacturePos ?? []).filter((row) =>
              wheres.every(([lhs, op, rhs]) => {
                if (!(lhs in row)) return true;
                if (op === "=") return row[lhs as keyof ManufacturePoRow] === rhs;
                if (op === "is") return row[lhs as keyof ManufacturePoRow] === rhs;
                return true;
              })
            );
          }
          return [];
        },
      };
      return chain;
    },
    insertInto: (table: string) => ({
      values: (values: unknown) => {
        const record: RecordedInsert = {
          kind: "insert",
          table,
          values,
          conflict: {},
        };
        writes.push(record);
        const doUpdateSet = (update: unknown) => {
          record.conflict.set =
            typeof update === "function"
              ? update({ ref: (name: string) => `ref:${name}` })
              : update;
          return { execute: async () => [] };
        };
        return {
          execute: async () => [],
          onConflict: (callback: (conflict: unknown) => unknown) => {
            callback({
              column: (column: string) => {
                record.conflict.column = column;
                return {
                  where: (lhs: string, op: string, rhs: unknown) => {
                    record.conflict.predicate = [lhs, op, rhs];
                    return { doUpdateSet };
                  },
                  doUpdateSet,
                };
              },
            });
            return { execute: async () => [] };
          },
        };
      },
    }),
    updateTable: (table: string) => {
      const record: RecordedUpdate = {
        kind: "update",
        table,
        set: {},
        wheres: [],
      };
      writes.push(record);
      return {
        set: (set: Record<string, unknown>) => {
          record.set = set;
          const chain = {
            where: (lhs: string, op: string, rhs: unknown) => {
              record.wheres.push([lhs, op, rhs]);
              return chain;
            },
            execute: async () => {
              if (table === "manufacture_pos" && set.superseded_at instanceof Date) {
                for (const row of options.manufacturePos ?? []) {
                  if (row.superseded_at == null) row.superseded_at = set.superseded_at;
                }
              }
              return [];
            },
          };
          return chain;
        },
      };
    },
  };
  mocks.transaction.mockReturnValue({
    execute: async (callback: (tx: typeof trx) => unknown) => callback(trx),
  });
  return { writes, trx, lockedTables };
}

function windowLine(
  lineId: string,
  position = 0,
  over: Partial<ManufactureLine> = {},
): ManufactureLine {
  return {
    lineId,
    kind: "window",
    roomLabel: "Living",
    roomPosition: 0,
    position,
    line: "curtain",
    description: null,
    widthCm: 200,
    heightCm: 250,
    splitLeftCm: null,
    splitRightCm: null,
    draw: null,
    sFold: false,
    curtainHeightPreference: null,
    ...over,
  };
}

function meshLine(
  lineId: string,
  position = 0,
  over: Partial<ManufactureLine> = {},
): ManufactureLine {
  return {
    lineId,
    kind: "mesh_panel",
    roomLabel: "Balcony",
    roomPosition: 0,
    position,
    line: "mesh",
    description: null,
    widthCm: 150,
    heightCm: 240,
    splitLeftCm: null,
    splitRightCm: null,
    meshSplitLeftCm: null,
    meshSplitRightCm: null,
    meshCategoryId: "air",
    meshDraw: "Single Left",
    openingType: "window",
    isLShape: false,
    drawRulesExempt: false,
    draw: null,
    sFold: false,
    curtainHeightPreference: null,
    ...over,
  };
}

const allowanceBook = {
  curtain: { widthDeltaCm: 10, heightDeltaCm: -5 },
  blind: { widthDeltaCm: 2, heightDeltaCm: 2 },
  mesh: { widthDeltaCm: 0, heightDeltaCm: 0 },
};

const meshRules = {
  air: {
    name: "AirGuard",
    doubleDrawDynamicEnabled: false,
    doubleDrawMinSurchargeBps: 1000,
    doubleDrawMarginStepBps: 100,
    singleDrawMaxCm: 150,
    doubleDrawMaxCm: 300,
    overLimitAction: "block" as const,
    allowsSlidingDoor: false,
    allowsLShape: false,
  },
};

function payloadFor(lines: ManufactureLine[]) {
  return {
    orderId,
    lines: lines.map((line) => ({ lineId: line.lineId, kind: line.kind })),
  };
}

const measurementInserts = (writes: Write[]) =>
  writes.filter(
    (w): w is RecordedInsert =>
      w.kind === "insert" && w.table === "manufacture_measurements",
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "ops" } });
  mocks.loadAllowanceBook.mockResolvedValue(allowanceBook);
  mocks.loadMeshDrawRules.mockResolvedValue({});
  mocks.dbOrder = undefined;
  mocks.dbRows = {};
  mocks.storageUpload.mockResolvedValue({ error: null });
  mocks.storageRemove.mockResolvedValue({ error: null });
  mocks.adminClient.mockReturnValue({
    storage: {
      from: () => ({
        upload: mocks.storageUpload,
        remove: mocks.storageRemove,
      }),
    },
  });
  mocks.orderStage = "order";
});

// Phase 18 §C: a quote does not exist for ops — refused as not found before
// the transaction opens.
describe("ops visibility", () => {
  it.each(["quote", "declined"])("refuses ops confirming measurements on a %s job", async (stage) => {
    mocks.orderStage = stage;
    const lines = [windowLine(windowId1, 0)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    setupOrder();
    await expect(confirmManufactureMeasurements(payloadFor(lines))).rejects.toThrow("Order not found");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("markOrderSentToVendor mesh purchase-order gate", () => {
  const meshPo = {
    id: meshPoIdA,
    category: "mesh" as const,
    superseded_at: null,
  };
  const secondVendorMeshPo = {
    id: meshPoIdVendor2,
    category: "mesh" as const,
    superseded_at: null,
  };

  function setupMeshOrder(
    manufacturePos: ManufacturePoRow[],
    meshPoEnabled = true,
  ) {
    return setupOrder("po_ready", [], undefined, {
      productLine: "mesh",
      meshPoEnabled,
      manufacturePos,
    });
  }

  beforeEach(() => {
    mocks.materializeShipmentManifest.mockResolvedValue(["mesh"]);
  });

  it("refuses a flagged mesh order with no mesh purchase order before the manifest or status write", async () => {
    const { writes } = setupMeshOrder([]);

    await expect(markOrderSentToVendor(orderId, [meshPoIdA])).rejects.toThrow(/mesh purchase order/i);

    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("refuses a flagged mesh order whose mesh purchase order has been superseded", async () => {
    const { writes } = setupMeshOrder([
      { ...meshPo, superseded_at: new Date("2026-12-01T10:00:00Z") },
    ]);

    await expect(markOrderSentToVendor(orderId, [meshPoIdA])).rejects.toThrow(/mesh purchase order/i);

    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("refuses a flagged mesh order when the current purchase order is for another category", async () => {
    const { writes } = setupMeshOrder([
      { id: blindPoId, category: "blind", superseded_at: null },
    ]);

    await expect(markOrderSentToVendor(orderId, [blindPoId])).rejects.toThrow(/mesh purchase order/i);

    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("accepts a flagged mesh order when the reviewed id exactly matches the current mesh purchase order", async () => {
    const { writes } = setupMeshOrder([meshPo]);

    await markOrderSentToVendor(orderId, [meshPoIdA]);

    expect(mocks.materializeShipmentManifest).toHaveBeenCalled();
    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "insert",
        table: "order_status_events",
        values: expect.objectContaining({ status: "sent_to_vendor" }),
      }),
    );
  });

  it("accepts the exact reviewed set when two vendors have current mesh purchase orders", async () => {
    const { writes } = setupMeshOrder([meshPo, secondVendorMeshPo]);

    await markOrderSentToVendor(orderId, [meshPoIdVendor2, meshPoIdA]);

    expect(mocks.materializeShipmentManifest).toHaveBeenCalled();
    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "insert",
        table: "order_status_events",
        values: expect.objectContaining({ status: "sent_to_vendor" }),
      }),
    );
  });

  it("refuses stale reviewed revision A after replacement B becomes current, with no manifest or status event", async () => {
    const { writes } = setupMeshOrder([
      { ...meshPo, id: meshPoIdB },
    ]);

    await expect(markOrderSentToVendor(orderId, [meshPoIdA])).rejects.toThrow(/refresh.*review|review.*refresh/i);

    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("refuses a flagged mesh handoff that omits the reviewed purchase-order ids", async () => {
    const { writes } = setupMeshOrder([meshPo]);

    await expect(markOrderSentToVendor(orderId)).rejects.toThrow(/review the current mesh purchase orders/i);

    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("refuses when one of two vendors is missing from the reviewed set", async () => {
    const { writes } = setupMeshOrder([meshPo, secondVendorMeshPo]);

    await expect(markOrderSentToVendor(orderId, [meshPoIdA])).rejects.toThrow(/refresh.*review|review.*refresh/i);

    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("rejects duplicate reviewed purchase-order ids", async () => {
    const { writes } = setupMeshOrder([meshPo]);

    await expect(
      markOrderSentToVendor(orderId, [meshPoIdA, meshPoIdA]),
    ).rejects.toThrow(/duplicate/i);

    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("rejects a malformed reviewed purchase-order id with the input validation", async () => {
    setupMeshOrder([meshPo]);

    await expect(
      markOrderSentToVendor(orderId, ["po-mesh-current"]),
    ).rejects.toThrow(/valid purchase order/i);

    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("keeps the one-argument API for a legacy curtain order", async () => {
    const { writes } = setupOrder("po_ready", [], undefined, {
      productLine: "curtain",
      manufacturePos: [{ id: blindPoId, category: "day", superseded_at: null }],
    });

    await markOrderSentToVendor(orderId);

    expect(mocks.materializeShipmentManifest).toHaveBeenCalled();
    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "insert",
        table: "order_status_events",
        values: expect.objectContaining({ status: "sent_to_vendor" }),
      }),
    );
  });

  it("keeps the legacy exemption and one-argument API for an unflagged mesh order", async () => {
    const { writes } = setupMeshOrder([], false);

    await markOrderSentToVendor(orderId);

    expect(mocks.materializeShipmentManifest).toHaveBeenCalled();
    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "insert",
        table: "order_status_events",
        values: expect.objectContaining({ status: "sent_to_vendor" }),
      }),
    );
  });
});

function meshMeasurementSnapshotRow(widthCm = 149) {
  return {
    mesh_panel_id: panelId,
    mfg_width_cm: widthCm,
    mfg_height_cm: 240,
    mfg_split_left_cm: null,
    mfg_split_right_cm: null,
    confirmed_at_text: "2026-12-15 10:00:00+00",
    updated_at_text: "2026-12-15 10:00:00+00",
  };
}

function setupProcurementGeneration(options: {
  initialMeasurements?: Record<string, unknown>[];
  lockedMeasurements?: Record<string, unknown>[];
  initialCurrentPoIds?: string[];
  lockedCurrentPoIds?: string[];
  lockedOrder?: Record<string, unknown>;
  commitError?: Error;
  productLine?: "curtain" | "mesh";
  meshPoEnabled?: boolean;
} = {}) {
  const productLine = options.productLine ?? "mesh";
  const meshPoEnabled = options.meshPoEnabled ?? true;
  const initialMeasurements = options.initialMeasurements ?? [meshMeasurementSnapshotRow()];
  const lockedMeasurements = options.lockedMeasurements ?? initialMeasurements;
  const initialCurrentPos = (options.initialCurrentPoIds ?? []).map((id) => ({ id }));
  const lockedCurrentPos = (options.lockedCurrentPoIds ?? options.initialCurrentPoIds ?? []).map((id) => ({ id }));
  const order = {
    current_status: "po_ready",
    product_line: productLine,
    mesh_po_enabled: meshPoEnabled,
    order_reference: "PO-MESH-1",
    po_customer_reference: "CUSTOMER-REF-1",
    delivery_vendor_id: "99999999-9999-4999-8999-999999999999",
  };
  const lockedOrder = options.lockedOrder ?? order;
  const writes: Write[] = [];
  const lockedTables: string[] = [];

  const trx = {
    selectFrom: (table: string) => {
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.selectAll = () => chain;
      chain.where = () => chain;
      chain.orderBy = () => chain;
      chain.forUpdate = () => {
        lockedTables.push(table);
        return chain;
      };
      chain.executeTakeFirst = async () =>
        table === "orders" ? lockedOrder : undefined;
      chain.execute = async () => {
        if (table === "manufacture_measurements") return lockedMeasurements;
        if (table === "manufacture_pos") return lockedCurrentPos;
        return [];
      };
      return chain;
    },
    insertInto: (table: string) => ({
      values: (values: unknown) => {
        writes.push({ kind: "insert", table, values, conflict: {} });
        return { execute: async () => [] };
      },
    }),
    updateTable: (table: string) => ({
      set: (set: Record<string, unknown>) => {
        writes.push({ kind: "update", table, set, wheres: [] });
        const chain: Record<string, unknown> = {};
        chain.where = () => chain;
        chain.execute = async () => [];
        return chain;
      },
    }),
  };
  mocks.transaction.mockReturnValue({
    execute: async (callback: (tx: typeof trx) => unknown) => {
      await callback(trx);
      if (options.commitError) throw options.commitError;
    },
  });

  mocks.dbOrder = order;
  mocks.dbRows = {
    manufacture_measurements: initialMeasurements,
    manufacture_pos: initialCurrentPos,
  };
  const vendorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const generatedDoc = {
    vendor: { id: vendorId },
    category: productLine === "mesh" ? "mesh" : "day",
    poNumber: order.order_reference,
    notes: null,
  };
  if (productLine === "mesh") {
    mocks.loadMeshPoInput.mockResolvedValue({ input: { fixture: "mesh" }, problems: [] });
    mocks.buildMeshPos.mockReturnValue({ problems: [], pos: [generatedDoc] });
  } else {
    mocks.loadPoInput.mockResolvedValue({ input: { fixture: "legacy" }, problems: [] });
    mocks.buildPos.mockReturnValue({ problems: [], pos: [generatedDoc] });
  }
  mocks.renderPo.mockResolvedValue(new Uint8Array([1, 2, 3]));

  return { writes, lockedTables };
}

async function actualGenerateOrderPos() {
  const actual = await vi.importActual<typeof import("./procurement")>("./procurement");
  return actual.generateOrderPos;
}

describe("generateOrderPos flagged mesh publish guard", () => {
  it("publishes a flagged mesh generation when the locked snapshot still matches", async () => {
    const { writes, lockedTables } = setupProcurementGeneration();
    const generate = await actualGenerateOrderPos();

    await expect(generate(orderId)).resolves.toEqual({ count: 1 });

    expect(lockedTables).toContain("orders");
    expect(writes).toContainEqual(
      expect.objectContaining({ kind: "update", table: "manufacture_pos" }),
    );
    expect(writes).toContainEqual(
      expect.objectContaining({ kind: "insert", table: "manufacture_pos" }),
    );
    expect(mocks.storageRemove).not.toHaveBeenCalled();
  });

  it("refuses to publish when frozen mesh measurements changed during generation, cleaning only this pre-commit upload", async () => {
    setupProcurementGeneration({
      lockedMeasurements: [meshMeasurementSnapshotRow(150)],
    });
    const generate = await actualGenerateOrderPos();

    await expect(generate(orderId)).rejects.toThrow(/frozen mesh measurements changed/i);

    expect(mocks.storageUpload).toHaveBeenCalledTimes(1);
    expect(mocks.storageRemove).toHaveBeenCalledTimes(1);
    expect(mocks.storageRemove).toHaveBeenCalledWith([
      expect.stringMatching(new RegExp(`^pos/${orderId}/`)),
    ]);
  });

  it("refuses an outdated overlapping generation when another generation publishes first", async () => {
    const { writes, lockedTables } = setupProcurementGeneration({
      initialCurrentPoIds: [],
      lockedCurrentPoIds: [meshPoIdB],
    });
    const generate = await actualGenerateOrderPos();

    await expect(generate(orderId)).rejects.toThrow(/another purchase order generation finished/i);

    expect(lockedTables).toContain("orders");
    expect(writes).toEqual([]);
    expect(mocks.storageRemove).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["order_reference", "PO-MESH-2"],
    ["po_customer_reference", "CUSTOMER-REF-2"],
    ["delivery_vendor_id", null],
  ] as const)("refuses when the editable PO detail %s changes during generation", async (field, value) => {
    const { writes } = setupProcurementGeneration({
      lockedOrder: {
        current_status: "po_ready",
        product_line: "mesh",
        mesh_po_enabled: true,
        order_reference: "PO-MESH-1",
        po_customer_reference: "CUSTOMER-REF-1",
        delivery_vendor_id: "99999999-9999-4999-8999-999999999999",
        [field]: value,
      },
    });
    const generate = await actualGenerateOrderPos();

    await expect(generate(orderId)).rejects.toThrow(/PO details changed/i);

    expect(writes).toEqual([]);
    expect(mocks.storageRemove).toHaveBeenCalledTimes(1);
  });

  it("keeps the original stale-generation error when orphan cleanup also fails", async () => {
    setupProcurementGeneration({
      lockedMeasurements: [meshMeasurementSnapshotRow(150)],
    });
    mocks.storageRemove.mockResolvedValueOnce({ error: { message: "cleanup unavailable" } });
    const generate = await actualGenerateOrderPos();

    await expect(generate(orderId)).rejects.toThrow(/frozen mesh measurements changed/i);

    expect(mocks.storageRemove).toHaveBeenCalledTimes(1);
  });

  it("never removes uploaded objects when the publish commit outcome is ambiguous", async () => {
    const { writes } = setupProcurementGeneration({
      commitError: new Error("commit acknowledgement lost"),
    });
    const generate = await actualGenerateOrderPos();

    await expect(generate(orderId)).rejects.toThrow(/commit acknowledgement lost/i);

    expect(writes).toContainEqual(
      expect.objectContaining({ kind: "insert", table: "manufacture_pos" }),
    );
    expect(mocks.storageRemove).not.toHaveBeenCalled();
  });

  it("leaves legacy non-mesh generation without the mesh lock or cleanup behaviour", async () => {
    const { lockedTables } = setupProcurementGeneration({
      productLine: "curtain",
      meshPoEnabled: false,
      commitError: new Error("commit acknowledgement lost"),
    });
    const generate = await actualGenerateOrderPos();

    await expect(generate(orderId)).rejects.toThrow(/commit acknowledgement lost/i);

    expect(lockedTables).not.toContain("orders");
    expect(mocks.storageRemove).not.toHaveBeenCalled();
  });
});

describe("mesh PO vendor note carry-forward", () => {
  it("keeps current wording and uses only the newest superseded wording as a retry fallback", async () => {
    const actual = await vi.importActual<typeof import("@/lib/po/load")>("@/lib/po/load");
    const vendor1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const vendor2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const vendor3 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    const notes = actual.meshPoNotesByDocument([
      // Rows are newest-first, as loadMeshPoInput orders them.
      { vendor_id: vendor1, category: "mesh", notes: "current wording", superseded_at: null },
      { vendor_id: vendor1, category: "mesh", notes: "older wording", superseded_at: new Date("2026-12-02T10:00:00Z") },
      { vendor_id: vendor2, category: "mesh", notes: "newest superseded wording", superseded_at: new Date("2026-12-03T10:00:00Z") },
      { vendor_id: vendor2, category: "mesh", notes: "oldest superseded wording", superseded_at: new Date("2026-12-01T10:00:00Z") },
      { vendor_id: vendor3, category: "mesh", notes: null, superseded_at: null },
      { vendor_id: vendor3, category: "mesh", notes: "must not resurrect", superseded_at: new Date("2026-12-02T10:00:00Z") },
    ]);

    expect(notes.get(`${vendor1}:mesh`)).toBe("current wording");
    expect(notes.get(`${vendor2}:mesh`)).toBe("newest superseded wording");
    expect(notes.get(`${vendor3}:mesh`)).toBeNull();
  });
});

describe("confirmManufactureMeasurements re-confirmation upsert", () => {
  it("writes window rows as an upsert keyed on window_id and still records the po_ready event", async () => {
    const lines = [windowLine(windowId1, 0), windowLine(windowId2, 1)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const inserts = measurementInserts(writes);
    expect(inserts).toHaveLength(1);
    const insert = inserts[0];
    expect(insert.conflict.column).toBe("window_id");
    expect(insert.conflict.predicate).toEqual(["window_id", "is not", null]);

    // Every measurement column is refreshed from the incoming row.
    const set = insert.conflict.set ?? {};
    for (const column of [
      "order_id",
      "source_width_cm",
      "source_height_cm",
      "width_delta_cm",
      "height_delta_cm",
      "mfg_width_cm",
      "mfg_height_cm",
      "curtain_height_preference",
      "mfg_split_left_cm",
      "mfg_split_right_cm",
      "is_overridden",
      "override_reason",
      "confirmed_by",
    ]) {
      expect(set[column]).toBe(`ref:excluded.${column}`);
    }
    // confirmed_at's default only fires on insert; the update must set it.
    expect(set.confirmed_at).toBeDefined();

    const rows = insert.values as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      order_id: orderId,
      window_id: windowId1,
      mesh_panel_id: null,
      mfg_width_cm: 210,
      mfg_height_cm: 245,
      confirmed_by: "ops-user",
    });

    const statusEvent = writes.find(
      (w) => w.kind === "insert" && w.table === "order_status_events",
    );
    expect(statusEvent).toBeDefined();
    expect(
      (statusEvent as RecordedInsert).values,
    ).toMatchObject({ order_id: orderId, status: "po_ready" });
  });

  it("derives height from the saved drop — replacing, never stacking with, the configured allowance", async () => {
    // Book: curtain +10/−5. A "touch" window manufactures at measured −2 and
    // snapshots the preference; a legacy-null window keeps the configured −5
    // and snapshots null, so the frozen row still explains its delta.
    const lines = [
      windowLine(windowId1, 0, { curtainHeightPreference: "touch" }),
      windowLine(windowId2, 1),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      window_id: windowId1,
      mfg_width_cm: 210,
      mfg_height_cm: 248,
      height_delta_cm: -2,
      curtain_height_preference: "touch",
    });
    expect(rows[1]).toMatchObject({
      window_id: windowId2,
      mfg_width_cm: 210,
      mfg_height_cm: 245,
      height_delta_cm: -5,
      curtain_height_preference: null,
    });
  });

  it("writes a mesh-panel row with the mesh_panel_id conflict target", async () => {
    const lines = [meshLine(panelId)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const inserts = measurementInserts(writes);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].conflict.column).toBe("mesh_panel_id");
    expect(inserts[0].conflict.predicate).toEqual([
      "mesh_panel_id",
      "is not",
      null,
    ]);
    const rows = inserts[0].values as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      window_id: null,
      mesh_panel_id: panelId,
    });
  });

  it("issues no mesh statement for a window-only order", async () => {
    const lines = [windowLine(windowId1)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const inserts = measurementInserts(writes);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].conflict.column).toBe("window_id");
  });

  it("supersedes the order's current POs in the same transaction, before the status event", async () => {
    const lines = [windowLine(windowId1)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const poUpdate = writes.find(
      (w): w is RecordedUpdate =>
        w.kind === "update" && w.table === "manufacture_pos",
    );
    expect(poUpdate).toBeDefined();
    expect(poUpdate!.set.superseded_at).toBeInstanceOf(Date);
    expect(poUpdate!.wheres).toEqual([
      ["order_id", "=", orderId],
      ["superseded_at", "is", null],
    ]);

    const supersedeIndex = writes.indexOf(poUpdate!);
    const eventIndex = writes.findIndex(
      (w) => w.kind === "insert" && w.table === "order_status_events",
    );
    expect(eventIndex).toBeGreaterThan(-1);
    expect(supersedeIndex).toBeLessThan(eventIndex);
  });
});

describe("confirmManufactureMeasurements mesh draw rules", () => {
  it("confirms a mesh Double with measured splits while writing null PO-split columns", async () => {
    const lines = [
      meshLine(panelId, 0, {
        widthCm: 225,
        meshDraw: "Double",
        meshSplitLeftCm: 150,
        meshSplitRightCm: 75,
      }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      window_id: null,
      mesh_panel_id: panelId,
      mfg_width_cm: 225,
      mfg_split_left_cm: null,
      mfg_split_right_cm: null,
      is_overridden: false,
    });
  });

  it("rejects PO split fields injected onto a mesh line", async () => {
    const lines = [
      meshLine(panelId, 0, {
        widthCm: 225,
        meshDraw: "Double",
        meshSplitLeftCm: 150,
        meshSplitRightCm: 75,
      }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await expect(
      confirmManufactureMeasurements({
        orderId,
        lines: [
          {
            lineId: panelId,
            kind: "mesh_panel",
            mfgSplitLeftCm: 150,
            mfgSplitRightCm: 75,
          },
        ],
      }),
    ).rejects.toThrow(/does not use PO split widths/);
    expect(writes).toEqual([]);
  });

  it("rejects a manufacturing width whose scaled measured leaf exceeds the single-draw max", async () => {
    const lines = [
      meshLine(panelId, 0, {
        widthCm: 225,
        meshDraw: "Double",
        meshSplitLeftCm: 150,
        meshSplitRightCm: 75,
      }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    const { writes } = setupOrder();

    await expect(
      confirmManufactureMeasurements({
        orderId,
        lines: [{ lineId: panelId, kind: "mesh_panel", overrideWidthCm: 240 }],
      }),
    ).rejects.toThrow(
      "Balcony Panel 1: Left leaf 1.60 m is over the 1.5 m leaf max.",
    );
    expect(writes).toEqual([]);
  });

  it("rejects a manufacturing-width override that takes a non-exempt AirGuard panel over its single-draw max", async () => {
    const lines = [meshLine(panelId, 0, { widthCm: 149 })];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    const { writes } = setupOrder();

    await expect(
      confirmManufactureMeasurements({
        orderId,
        lines: [{ lineId: panelId, kind: "mesh_panel", overrideWidthCm: 151 }],
      }),
    ).rejects.toThrow(/AirGuard single draw is max 1\.5 m/);
    expect(writes).toEqual([]);
  });

  it("confirms the same override on an exempt grandfathered panel", async () => {
    const lines = [meshLine(panelId, 0, { widthCm: 149, drawRulesExempt: true })];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements({
      orderId,
      lines: [{ lineId: panelId, kind: "mesh_panel", overrideWidthCm: 151 }],
    });

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      mesh_panel_id: panelId,
      mfg_width_cm: 151,
    });
  });
});

describe("confirmManufactureMeasurements S-fold beads", () => {
  it("freezes the measured-width default on an unedited S-fold line", async () => {
    const lines = [
      windowLine(windowId1, 0, { sFold: true, draw: "Single Left" }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    // ceil(200 / 12) * 2 = 34 — from the measured width, not 210 mfg.
    expect(rows[0]).toMatchObject({
      sfold_bead_count: 34,
      sfold_bead_count_left: null,
      sfold_bead_count_right: null,
      is_overridden: false,
    });
  });

  it("freezes a left/right pair from the measured split on a double draw", async () => {
    const lines = [
      windowLine(windowId1, 0, {
        sFold: true,
        draw: "Double",
        widthCm: 336,
        splitLeftCm: 120,
        splitRightCm: 216,
      }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements({
      orderId,
      lines: [
        {
          lineId: windowId1,
          kind: "window",
          // The measured split requires a PO split totaling the 346 mfg
          // width — the beads below still come from the MEASURED split.
          mfgSplitLeftCm: 124,
          mfgSplitRightCm: 222,
        },
      ],
    });

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    // Measured leaves, not manufacturing: ceil(120/12)*2 and ceil(216/12)*2.
    expect(rows[0]).toMatchObject({
      sfold_bead_count: null,
      sfold_bead_count_left: 20,
      sfold_bead_count_right: 36,
    });
  });

  it("stores a typed count and marks the row overridden", async () => {
    const lines = [
      windowLine(windowId1, 0, { sFold: true, draw: "Single Left" }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements({
      orderId,
      lines: [
        {
          lineId: windowId1,
          kind: "window",
          sFoldBeadCount: 28,
          overrideReason: "vendor standard runner",
        },
      ],
    });

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      sfold_bead_count: 28,
      is_overridden: true,
      override_reason: "vendor standard runner",
    });
  });

  it("rejects a bead count injected on a non-S-fold line", async () => {
    const lines = [windowLine(windowId1)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await expect(
      confirmManufactureMeasurements({
        orderId,
        lines: [
          { lineId: windowId1, kind: "window", sFoldBeadCount: 28 },
        ],
      }),
    ).rejects.toThrow(/not an S-fold curtain/);
    expect(writes).toEqual([]);
  });

  it("rejects a pair submitted on a single-draw S-fold window", async () => {
    const lines = [
      windowLine(windowId1, 0, { sFold: true, draw: "Single Left" }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await expect(
      confirmManufactureMeasurements({
        orderId,
        lines: [
          {
            lineId: windowId1,
            kind: "window",
            sFoldBeadLeft: 20,
            sFoldBeadRight: 22,
          },
        ],
      }),
    ).rejects.toThrow(/single draw/);
    expect(writes).toEqual([]);
  });
});

describe("confirmManufactureMeasurements refusals", () => {
  it("rejects an order that is not at deposit_received and writes nothing", async () => {
    const lines = [windowLine(windowId1)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder("po_ready");

    await expect(
      confirmManufactureMeasurements(payloadFor(lines)),
    ).rejects.toThrow(/can only be confirmed from "Deposit Received"/);
    expect(writes).toEqual([]);
  });

  it.each([
    ["a held payment claim", { payment_state: "idle", claim_token: "claim-1", claim_kind: "payment" }],
    ["a pending payment", { payment_state: "pending", claim_token: null, claim_kind: null }],
    ["an uncertain payment", { payment_state: "uncertain", claim_token: null, claim_kind: null }],
  ])("rejects confirmation with %s before reading measurements", async (_label, paymentLedger) => {
    const lines = [windowLine(windowId1)];
    const { writes, lockedTables } = setupOrder("deposit_received", [], paymentLedger);

    await expect(
      confirmManufactureMeasurements(payloadFor(lines)),
    ).rejects.toThrow("Open the invoice workspace and reconcile the payment first.");
    expect(writes).toEqual([]);
    expect(mocks.loadManufactureLines).not.toHaveBeenCalled();
    expect(lockedTables).toEqual(["orders", "order_invoice_ledger"]);
  });

  it("rejects a payload whose line set does not match the order", async () => {
    const lines = [windowLine(windowId1)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await expect(
      confirmManufactureMeasurements({
        orderId,
        lines: [
          { lineId: windowId1, kind: "window" },
          { lineId: windowId2, kind: "window" },
        ],
      }),
    ).rejects.toThrow(/changed since the page was loaded/);
    expect(writes).toEqual([]);
  });

  it("guards with requireRole ops/admin", async () => {
    const lines = [windowLine(windowId1)];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    expect(mocks.requireRole).toHaveBeenCalledWith(["ops", "admin"]);
  });
});


describe("confirmManufactureMeasurements — track-only rails", () => {
  it("confirms a rail on width alone, storing 0 as no-height-to-cut", async () => {
    const lines = [
      windowLine(windowId1, 0, {
        trackOnly: true,
        windowName: "Balcony",
        heightCm: null,
        description: "Track only — double track",
      }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    // curtain widthDelta +10 → 210. No height axis: stored 0, delta 0.
    expect(rows[0]).toMatchObject({
      window_id: windowId1,
      source_width_cm: 200,
      source_height_cm: 0,
      width_delta_cm: 10,
      height_delta_cm: 0,
      mfg_width_cm: 210,
      mfg_height_cm: 0,
    });
  });

  it("applies a measured height when the rail happens to have one", async () => {
    const lines = [
      windowLine(windowId1, 0, { trackOnly: true, heightCm: 250 }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      source_height_cm: 250,
      mfg_height_cm: 245, // −5 curtain heightDelta applied
    });
  });

  it("still refuses a rail with no measured width", async () => {
    const lines = [
      windowLine(windowId1, 0, {
        trackOnly: true,
        windowName: "Balcony",
        widthCm: null,
        heightCm: null,
      }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await expect(
      confirmManufactureMeasurements(payloadFor(lines)),
    ).rejects.toThrow(/no measured width/);
    expect(writes).toEqual([]);
  });

  it("never lets a stray curtain drop reach a rail — configured delta, null snapshot", async () => {
    // Defence in depth: loadManufactureLines nulls the preference on a rail,
    // and the action must too. A stray value applies neither the preference
    // delta to a measured height nor lands on the frozen row.
    const lines = [
      windowLine(windowId1, 0, {
        trackOnly: true,
        heightCm: 250,
        curtainHeightPreference: "more_sweep",
      }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    // Configured −5, NOT more_sweep +2 — and the snapshot stays null.
    expect(rows[0]).toMatchObject({
      mfg_height_cm: 245,
      height_delta_cm: -5,
      curtain_height_preference: null,
    });
  });

  it("confirms a rail and a preferred curtain in the same order", async () => {
    // The two features coexist on one order: the rail freezes on width alone
    // while the curtain's saved drop replaces the configured −5 with 0.
    const lines = [
      windowLine(windowId1, 0, {
        trackOnly: true,
        heightCm: null,
        description: "Track only — double track",
      }),
      windowLine(windowId2, 1, { curtainHeightPreference: "sweep" }),
    ];
    mocks.loadManufactureLines.mockResolvedValue(lines);
    const { writes } = setupOrder();

    await confirmManufactureMeasurements(payloadFor(lines));

    const rows = measurementInserts(writes)[0]
      .values as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      window_id: windowId1,
      mfg_width_cm: 210,
      mfg_height_cm: 0,
      curtain_height_preference: null,
    });
    expect(rows[1]).toMatchObject({
      window_id: windowId2,
      mfg_height_cm: 250,
      height_delta_cm: 0,
      curtain_height_preference: "sweep",
    });
  });
});

describe("amendManufactureMeasurements mesh draw rules", () => {
  const storedMesh = {
    id: "10101010-1010-4010-8010-101010101010",
    window_id: null,
    mesh_panel_id: panelId,
    source_width_cm: 149,
    source_height_cm: 240,
    mfg_split_left_cm: null,
    mfg_split_right_cm: null,
  };

  const amendMesh = (drawRulesExempt = false) => {
    mocks.loadManufactureLines.mockResolvedValue([
      meshLine(panelId, 0, { widthCm: 149, drawRulesExempt }),
    ]);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    return setupOrder("po_ready", [storedMesh]);
  };

  it("applies the same over-limit block when an amendment widens a non-exempt AirGuard panel", async () => {
    const { writes } = amendMesh(false);

    await expect(
      amendManufactureMeasurements({
        orderId,
        reason: "site re-measure",
        lines: [{ lineId: panelId, mfgWidthCm: 151, mfgHeightCm: 240 }],
      }),
    ).rejects.toThrow(/AirGuard single draw is max 1\.5 m/);
    expect(writes).toEqual([]);
    expect(mocks.generateOrderPos).not.toHaveBeenCalled();
  });

  it("lets the same amendment through on an exempt grandfathered panel", async () => {
    const { writes } = amendMesh(true);

    await amendManufactureMeasurements({
      orderId,
      reason: "site re-measure",
      lines: [{ lineId: panelId, mfgWidthCm: 151, mfgHeightCm: 240 }],
    });

    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "update",
        table: "manufacture_measurements",
        set: expect.objectContaining({ mfg_width_cm: 151 }),
      }),
    );
    expect(mocks.generateOrderPos).toHaveBeenCalledWith(orderId);
  });

  const storedDoubleMesh = {
    ...storedMesh,
    source_width_cm: 225,
  };

  const doubleMeshLine = (drawRulesExempt: boolean) =>
    meshLine(panelId, 0, {
      widthCm: 225,
      meshDraw: "Double",
      meshSplitLeftCm: 150,
      meshSplitRightCm: 75,
      drawRulesExempt,
    });

  it("blocks an amendment when the scaled measured leaf exceeds the single-draw max", async () => {
    mocks.loadManufactureLines.mockResolvedValue([doubleMeshLine(false)]);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    const { writes } = setupOrder("po_ready", [storedDoubleMesh]);

    await expect(
      amendManufactureMeasurements({
        orderId,
        reason: "site re-measure",
        lines: [{ lineId: panelId, mfgWidthCm: 240, mfgHeightCm: 240 }],
      }),
    ).rejects.toThrow(
      "Balcony Panel 1: Left leaf 1.60 m is over the 1.5 m leaf max.",
    );
    expect(writes).toEqual([]);
    expect(mocks.generateOrderPos).not.toHaveBeenCalled();
  });

  it("names a blocked amended panel by its window name", async () => {
    mocks.loadManufactureLines.mockResolvedValue([
      { ...doubleMeshLine(false), windowName: "Window 2 (bigger window)" },
    ]);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    const { writes } = setupOrder("po_ready", [storedDoubleMesh]);

    await expect(
      amendManufactureMeasurements({
        orderId,
        reason: "site re-measure",
        lines: [{ lineId: panelId, mfgWidthCm: 240, mfgHeightCm: 240 }],
      }),
    ).rejects.toThrow(
      "Balcony Window 2 (bigger window): Left leaf 1.60 m is over the 1.5 m leaf max.",
    );
    expect(writes).toEqual([]);
  });

  it("lets the same scaled leaf amendment through on an exempt panel", async () => {
    mocks.loadManufactureLines.mockResolvedValue([doubleMeshLine(true)]);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    const { writes } = setupOrder("po_ready", [storedDoubleMesh]);

    await amendManufactureMeasurements({
      orderId,
      reason: "site re-measure",
      lines: [{ lineId: panelId, mfgWidthCm: 240, mfgHeightCm: 240 }],
    });

    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "update",
        table: "manufacture_measurements",
        set: expect.objectContaining({
          mfg_width_cm: 240,
          mfg_split_left_cm: null,
          mfg_split_right_cm: null,
        }),
      }),
    );
    expect(mocks.generateOrderPos).toHaveBeenCalledWith(orderId);
  });
});

describe("amendManufactureMeasurements flagged mesh PO reissue", () => {
  const storedMesh = {
    id: "20202020-2020-4020-8020-202020202020",
    window_id: null,
    mesh_panel_id: panelId,
    source_width_cm: 149,
    source_height_cm: 240,
    mfg_split_left_cm: null,
    mfg_split_right_cm: null,
  };

  function setupMeshAmend(meshPoEnabled = true) {
    mocks.loadManufactureLines.mockResolvedValue([
      meshLine(panelId, 0, { widthCm: 149 }),
    ]);
    mocks.loadMeshDrawRules.mockResolvedValue(meshRules);
    const currentPo: ManufacturePoRow = {
      id: meshPoBeforeAmendId,
      category: "mesh",
      superseded_at: null,
    };
    const setup = setupOrder("po_ready", [storedMesh], undefined, {
      productLine: "mesh",
      meshPoEnabled,
      manufacturePos: meshPoEnabled ? [currentPo] : [],
    });
    return { ...setup, currentPo };
  }

  const input = {
    orderId,
    reason: "site re-measure",
    lines: [{ lineId: panelId, mfgWidthCm: 149.5, mfgHeightCm: 240 }],
  };

  it("locks the order, supersedes the mesh PO in the measurement transaction, and returns no warning after a successful reissue", async () => {
    const { writes, lockedTables } = setupMeshAmend();

    await expect(amendManufactureMeasurements(input)).resolves.toEqual({ poWarning: null });

    expect(lockedTables[0]).toBe("orders");
    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "update",
        table: "manufacture_measurements",
        set: expect.objectContaining({ mfg_width_cm: 149.5 }),
      }),
    );
    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "update",
        table: "manufacture_pos",
        set: expect.objectContaining({ superseded_at: expect.any(Date) }),
        wheres: expect.arrayContaining([
          ["order_id", "=", orderId],
          ["category", "=", "mesh"],
          ["superseded_at", "is", null],
        ]),
      }),
    );
    expect(mocks.generateOrderPos).toHaveBeenCalledWith(orderId);
  });

  it("returns the reissue failure as a warning and leaves the stale PO unable to be marked sent", async () => {
    const { writes } = setupMeshAmend();
    mocks.generateOrderPos.mockRejectedValueOnce(new Error("storage unavailable"));
    mocks.materializeShipmentManifest.mockResolvedValue(["mesh"]);

    await expect(amendManufactureMeasurements(input)).resolves.toEqual({
      poWarning: "storage unavailable",
    });

    // The measurement correction and its audit event are already committed;
    // only the replacement document failed.
    expect(writes).toContainEqual(
      expect.objectContaining({ kind: "update", table: "manufacture_measurements" }),
    );
    expect(writes).toContainEqual(
      expect.objectContaining({ kind: "insert", table: "order_status_events" }),
    );

    await expect(markOrderSentToVendor(orderId)).rejects.toThrow(/mesh purchase order/i);
    expect(mocks.materializeShipmentManifest).not.toHaveBeenCalled();
  });

  it("keeps an unflagged mesh order manual: measurements save without superseding or generating a PO", async () => {
    const { writes } = setupMeshAmend(false);

    await expect(amendManufactureMeasurements(input)).resolves.toEqual({ poWarning: null });

    expect(writes).toContainEqual(
      expect.objectContaining({ kind: "update", table: "manufacture_measurements" }),
    );
    expect(writes.some((write) => write.table === "manufacture_pos")).toBe(false);
    expect(mocks.generateOrderPos).not.toHaveBeenCalled();
  });
});

describe("amendManufactureMeasurements — track-only rails", () => {
  const storedRail = {
    id: "30303030-3030-4030-8030-303030303030", window_id: windowId1, mesh_panel_id: null,
    source_width_cm: 200, source_height_cm: 0,
    mfg_split_left_cm: null, mfg_split_right_cm: null,
  };

  it("amends the cut width with a null height — a rail has none", async () => {
    mocks.loadManufactureLines.mockResolvedValue([
      windowLine(windowId1, 0, { trackOnly: true, heightCm: null }),
    ]);
    const { writes } = setupOrder("po_ready", [storedRail]);

    await amendManufactureMeasurements({
      orderId,
      reason: "Vendor asked 190",
      lines: [{ lineId: windowId1, mfgWidthCm: 190, mfgHeightCm: null }],
    });

    expect(writes).toContainEqual(
      expect.objectContaining({
        kind: "update",
        table: "manufacture_measurements",
        set: expect.objectContaining({
          mfg_width_cm: 190,
          mfg_height_cm: 0,
          height_delta_cm: 0,
        }),
      }),
    );
    expect(mocks.generateOrderPos).toHaveBeenCalledWith(orderId);
  });

  it("still refuses a null height on a covered line — whatever the stored source height", async () => {
    mocks.loadManufactureLines.mockResolvedValue([windowLine(windowId1, 0)]);
    const { writes } = setupOrder("po_ready", [
      {
        // Even a legacy covered row with no stored source height may not be
        // amended to null — the invariant keys on trackOnly identity.
        id: "40404040-4040-4040-8040-404040404040", window_id: windowId1, mesh_panel_id: null,
        source_width_cm: 150, source_height_cm: 0,
        mfg_split_left_cm: null, mfg_split_right_cm: null,
      },
    ]);

    await expect(
      amendManufactureMeasurements({
        orderId,
        reason: "x",
        lines: [{ lineId: windowId1, mfgWidthCm: 148, mfgHeightCm: null }],
      }),
    ).rejects.toThrow();
    expect(writes).toEqual([]);
    expect(mocks.generateOrderPos).not.toHaveBeenCalled();
  });
});

describe("amendManufactureMeasurements bead persistence", () => {
  const stored = { id: "40404040-4040-4040-8040-404040404040", window_id: windowId1, mesh_panel_id: null,
    source_width_cm: 150, source_height_cm: 250, mfg_split_left_cm: null, mfg_split_right_cm: null };
  const amendment = (extra: Record<string, unknown> = {}) => ({ orderId, reason: "Local bead adjustment",
    lines: [{ lineId: windowId1, mfgWidthCm: 148, mfgHeightCm: 245, ...extra }] });
  it("saves bead-only changes, audits them and regenerates the PO", async () => {
    mocks.loadManufactureLines.mockResolvedValue([windowLine(windowId1, 0, { sFold: true, draw: "Single Left" })]);
    const { writes } = setupOrder("po_ready", [stored]);
    await amendManufactureMeasurements(amendment({ sFoldBeadCount: 28 }));
    expect(writes).toContainEqual(expect.objectContaining({ kind: "update", table: "manufacture_measurements",
      set: expect.objectContaining({ sfold_bead_count: 28, sfold_bead_count_left: null, sfold_bead_count_right: null }) }));
    expect(writes).toContainEqual(expect.objectContaining({ table: "order_status_events",
      values: expect.objectContaining({ note: "[MEASUREMENTS AMENDED] Local bead adjustment" }) }));
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expect(mocks.generateOrderPos).toHaveBeenCalledWith(orderId);
  });
  it.each([null, 28])("preserves stored bead value %s when dimensions alone change", async (count) => {
    mocks.loadManufactureLines.mockResolvedValue([windowLine(windowId1, 0, { sFold: true, draw: "Single Left" })]);
    const { writes } = setupOrder("po_ready", [{ ...stored, sfold_bead_count: count }]);
    await amendManufactureMeasurements(amendment({ mfgWidthCm: 146 }));
    const update = writes.find((w): w is RecordedUpdate => w.kind === "update");
    expect(update?.set).toMatchObject({ mfg_width_cm: 146 });
    expect(Object.keys(update!.set).filter(k => k.startsWith("sfold_bead"))).toEqual([]);
  });
  it.each([
    { sFold: false, draw: "Single Left" as const, fields: { sFoldBeadCount: 28 } },
    { sFold: true, draw: "Double" as const, fields: { sFoldBeadCount: 28 } },
    { sFold: true, draw: "Single Left" as const, fields: { sFoldBeadLeft: 20, sFoldBeadRight: 26 } },
  ])("rejects ineligible or wrong-shaped bead changes $draw $sFold", async ({ sFold, draw, fields }) => {
    mocks.loadManufactureLines.mockResolvedValue([windowLine(windowId1, 0, { sFold, draw })]);
    const { writes } = setupOrder("po_ready", [stored]);
    await expect(amendManufactureMeasurements(amendment(fields))).rejects.toThrow();
    expect(writes).toEqual([]);
    expect(mocks.generateOrderPos).not.toHaveBeenCalled();
  });
});
