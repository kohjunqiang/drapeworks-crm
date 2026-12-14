import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from "kysely";
import { describe, expect, it, vi } from "vitest";

import type { DB } from "@/lib/db/schema";

import {
  assertDepositAllowed,
  assertOrderIdVisible,
  assertOrderVisible,
  assertRoomOrderVisible,
  assertWindowOrderVisible,
  DECLINED_QUOTE_MESSAGE,
  DEPOSIT_ADMIN_ONLY_MESSAGE,
  depositRefusal,
  ORDER_NOT_FOUND_MESSAGE,
  opsOrderFilterSql,
  orderVisibleTo,
} from "./visibility";

// Phase 18 §C: ops work only on Orders. A quote or declined job does not
// exist for them anywhere; consultants and admins see every stage.

const ops = { profile: { role: "ops" } };
const consultant = { profile: { role: "consultant" } };
const admin = { profile: { role: "admin" } };

const compiler = new Kysely<DB>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

/** A fake executor whose single lookup returns `row`, recording the tables read. */
function executor(row: Record<string, unknown> | undefined) {
  const tables: string[] = [];
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "where", "innerJoin"]) chain[method] = () => chain;
  chain.executeTakeFirst = async () => row;
  const selectFrom = vi.fn((table: string) => { tables.push(table); return chain; });
  return { exec: { selectFrom } as never, selectFrom, tables };
}

describe("orderVisibleTo / assertOrderVisible", () => {
  it.each(["quote", "declined"])("hides a %s job from ops as not found", (stage) => {
    expect(orderVisibleTo(ops, { stage })).toBe(false);
    expect(() => assertOrderVisible(ops, { stage })).toThrow(ORDER_NOT_FOUND_MESSAGE);
  });

  it("shows ops an Order, and consultants and admins every stage", () => {
    expect(orderVisibleTo(ops, { stage: "order" })).toBe(true);
    for (const session of [consultant, admin]) {
      for (const stage of ["quote", "order", "declined"]) expect(orderVisibleTo(session, { stage })).toBe(true);
    }
  });

  it("treats a missing row as not found for every role", () => {
    expect(orderVisibleTo(admin, undefined)).toBe(false);
    expect(() => assertOrderVisible(consultant, null)).toThrow(ORDER_NOT_FOUND_MESSAGE);
  });
});

describe("id-keyed guards (actions holding an order, room or window id)", () => {
  it.each([
    ["order", assertOrderIdVisible, ["orders"]],
    ["room", assertRoomOrderVisible, ["rooms"]],
    ["window", assertWindowOrderVisible, ["windows"]],
  ] as const)("refuses ops on a quote reached by %s id", async (_label, guard, tables) => {
    const quote = executor({ stage: "quote" });
    await expect(guard(quote.exec, ops, "id-1")).rejects.toThrow(ORDER_NOT_FOUND_MESSAGE);
    expect(quote.tables).toEqual(tables);
    await expect(guard(executor({ stage: "order" }).exec, ops, "id-1")).resolves.toBeUndefined();
    await expect(guard(executor(undefined).exec, ops, "id-1")).rejects.toThrow(ORDER_NOT_FOUND_MESSAGE);
  });

  it("skips the read entirely for consultants and admins", async () => {
    const read = executor({ stage: "quote" });
    await assertOrderIdVisible(read.exec, consultant, "id-1");
    await assertRoomOrderVisible(read.exec, admin, "id-1");
    await assertWindowOrderVisible(read.exec, consultant, "id-1");
    expect(read.selectFrom).not.toHaveBeenCalled();
  });
});

describe("opsOrderFilterSql (lists and counts)", () => {
  it("limits ops to non-draft Orders on the given alias", () => {
    expect(opsOrderFilterSql(ops).compile(compiler).sql).toBe(`("orders"."stage" = 'order' and not "orders"."is_draft")`);
    expect(opsOrderFilterSql(ops, "o").compile(compiler).sql).toBe(`("o"."stage" = 'order' and not "o"."is_draft")`);
  });

  it("filters nothing for consultants and admins", () => {
    expect(opsOrderFilterSql(consultant).compile(compiler).sql).toBe("true");
    expect(opsOrderFilterSql(admin).compile(compiler).sql).toBe("true");
  });
});

describe("depositRefusal (E1: admin-only at quote stage, before any Zoho call)", () => {
  const quote = (current_status = "quotation_sent", declined_at: unknown = null) => ({ current_status, declined_at, stage: declined_at ? "declined" : "quote" });

  it("lets only an admin record the deposit on a quote", () => {
    expect(depositRefusal(admin, quote())).toBeNull();
    expect(depositRefusal(admin, quote("order_recorded"))).toBeNull();
    expect(depositRefusal(consultant, quote())).toBe(DEPOSIT_ADMIN_ONLY_MESSAGE);
    expect(depositRefusal(ops, quote())).toBe(ORDER_NOT_FOUND_MESSAGE);
  });

  it("keeps the ops re-verify on an Order already at deposit_received", () => {
    expect(depositRefusal(ops, { current_status: "deposit_received", declined_at: null, stage: "order" })).toBeNull();
  });

  it("never takes a deposit on a declined quote, even from an admin", () => {
    expect(depositRefusal(admin, quote("quotation_sent", new Date()))).toBe(DECLINED_QUOTE_MESSAGE);
  });

  it("assertDepositAllowed reads the order and throws the refusal", async () => {
    await expect(assertDepositAllowed(executor(quote()).exec, consultant, "id-1")).rejects.toThrow(DEPOSIT_ADMIN_ONLY_MESSAGE);
    await expect(assertDepositAllowed(executor(quote()).exec, admin, "id-1")).resolves.toBeUndefined();
    await expect(assertDepositAllowed(executor(undefined).exec, admin, "id-1")).rejects.toThrow(ORDER_NOT_FOUND_MESSAGE);
  });
});
