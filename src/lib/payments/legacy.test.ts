import { readFileSync } from "node:fs";

import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from "kysely";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { isLegacy, legacyOrderSql, loadLegacyOrderIds, PAYMENTS_GO_LIVE } from "./legacy";

const compiler = new Kysely<Record<string, never>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

describe("legacyOrderSql", () => {
  it("compiles the status boundary, first-deposit subquery and go-live cutoff as one fragment", () => {
    const compiled = legacyOrderSql().compile(compiler);

    expect(compiled.sql).toContain("orders.current_status in");
    expect(compiled.sql).toContain("select min(ose.created_at)");
    expect(compiled.sql).toContain("ose.status = 'deposit_received'");
    expect(compiled.sql).toContain("::timestamptz");
    expect(compiled.parameters).toEqual([
      "deposit_received",
      "po_ready",
      "sent_to_vendor",
      "sent_logistic",
      "shipping_sg",
      "delivered_checked",
      "fulfilment",
      "installation_completed",
      "completed",
      PAYMENTS_GO_LIVE,
    ]);
  });
});

describe("the enforce migration cutoff", () => {
  it("uses the exact PAYMENTS_GO_LIVE literal so the SQL twin cannot drift", () => {
    const migration = readFileSync(
      new URL("../../../data/migrations/20261215100000_order_payments_enforce.ts", import.meta.url),
      "utf8",
    );

    expect(migration).toContain(`'${PAYMENTS_GO_LIVE}'::timestamptz`);
  });
});

describe("isLegacy", () => {
  const cutoff = "2030-01-01T00:00:00+08:00";
  const cutoffTime = new Date(cutoff).getTime();
  const beforeCutoff = new Date(cutoffTime - 1).toISOString();
  const afterCutoff = new Date(cutoffTime + 60 * 60 * 1000).toISOString();

  it("uses the first deposit time when it is before the go-live cutoff", () => {
    expect(isLegacy(beforeCutoff, afterCutoff, cutoff)).toBe(true);
  });

  it("treats the exact cutoff as non-legacy", () => {
    expect(isLegacy(cutoff, beforeCutoff, cutoff)).toBe(false);
  });

  it("falls back to the order creation time when no deposit event exists", () => {
    expect(isLegacy(null, beforeCutoff, cutoff)).toBe(true);
    expect(isLegacy(null, afterCutoff, cutoff)).toBe(false);
  });

  it("accepts Date objects and compares across the Singapore offset correctly", () => {
    expect(isLegacy(
      new Date(cutoffTime - 1),
      new Date(beforeCutoff),
      cutoff,
    )).toBe(true);
    expect(isLegacy(
      new Date(cutoffTime),
      new Date(beforeCutoff),
      cutoff,
    )).toBe(false);
  });
});

describe("loadLegacyOrderIds", () => {
  function fakeExecutor(rows: Array<{ id: string }>) {
    const builder: Record<string, unknown> = {};
    builder.select = vi.fn(() => builder);
    builder.where = vi.fn(() => builder);
    builder.execute = vi.fn(async () => rows);
    const executor = { selectFrom: vi.fn(() => builder) };
    return {
      builder,
      executor: executor as unknown as Parameters<typeof loadLegacyOrderIds>[0],
      selectFrom: executor.selectFrom,
    };
  }

  it("loads matching ids in one batch query and returns a set", async () => {
    const { builder, executor, selectFrom } = fakeExecutor([{ id: "a" }, { id: "c" }]);

    const result = await loadLegacyOrderIds(executor, ["a", "b", "c", "a"]);

    expect(result).toEqual(new Set(["a", "c"]));
    expect(selectFrom).toHaveBeenCalledTimes(1);
    expect(selectFrom).toHaveBeenCalledWith("orders");
    expect(builder.where).toHaveBeenNthCalledWith(1, "id", "in", ["a", "b", "c"]);
    expect(builder.where).toHaveBeenCalledTimes(2);
  });

  it("does not query for an empty id list", async () => {
    const { executor, selectFrom } = fakeExecutor([]);
    expect(await loadLegacyOrderIds(executor, [])).toEqual(new Set());
    expect(selectFrom).not.toHaveBeenCalled();
  });
});
