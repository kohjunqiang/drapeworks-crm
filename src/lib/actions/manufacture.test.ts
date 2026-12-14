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
  selectFrom: () => {
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.where = () => chain;
    chain.executeTakeFirst = async () => ({ stage: mocks.orderStage });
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
vi.mock("@/lib/logistics/load", () => ({
  materializeShipmentManifest: mocks.materializeShipmentManifest,
}));
vi.mock("./procurement", () => ({ generateOrderPos: mocks.generateOrderPos }));

import type { ManufactureLine } from "@/lib/manufacture/load";
import { amendManufactureMeasurements, confirmManufactureMeasurements } from "./manufacture";

const orderId = "a31fd642-0fe2-4066-9762-880b0e023471";
const windowId1 = "11111111-1111-4111-8111-111111111111";
const windowId2 = "22222222-2222-4222-8222-222222222222";
const panelId = "33333333-3333-4333-8333-333333333333";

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

function setupOrder(
  currentStatus = "deposit_received",
  measurements: Record<string, unknown>[] = [],
  paymentLedger?: { payment_state: string | null; claim_token: string | null; claim_kind: string | null },
) {
  const writes: Write[] = [];
  const lockedTables: string[] = [];
  const trx = {
    selectFrom: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        where: () => chain,
        forUpdate: () => {
          lockedTables.push(table);
          return chain;
        },
        executeTakeFirst: async () =>
          table === "orders"
            ? { current_status: currentStatus }
            : table === "order_invoice_ledger"
              ? paymentLedger ?? undefined
              : undefined,
        execute: async () => table === "manufacture_measurements" ? measurements : [],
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
            execute: async () => [],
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
    id: "stored-mesh",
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

describe("amendManufactureMeasurements — track-only rails", () => {
  const storedRail = {
    id: "stored-rail", window_id: windowId1, mesh_panel_id: null,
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
        id: "stored-row", window_id: windowId1, mesh_panel_id: null,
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
  const stored = { id: "stored-row", window_id: windowId1, mesh_panel_id: null,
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
