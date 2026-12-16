import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from "kysely";
import { describe, expect, it, vi } from "vitest";

import type { DB } from "@/lib/db/schema";

import { ensureTask } from "./tasks";

vi.mock("server-only", () => ({}));

function queryRecorder() {
  const queries: CompiledQuery[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query);
      return { rows: [] };
    },
    async *streamQuery() {},
  });
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, queries };
}

describe("durable installation tasks", () => {
  it.each(["preferences", "reschedule"] as const)(
    "revisions %s requests atomically and retains previously submitted details",
    async (kind) => {
      const { db, queries } = queryRecorder();
      await ensureTask(db, "order-1", kind, "New customer request");
      expect(queries[0].sql).toContain('on conflict ("order_id", "kind") where "resolved_at" is null');
      expect(queries[0].sql).toContain('"id" = gen_random_uuid()');
      expect(queries[0].sql).toContain("Previous request at");
      expect(queries[0].sql).toContain("installation_tasks.created_at at time zone 'Asia/Singapore'");
      expect(queries[0].sql).toContain("|| installation_tasks.note end");
      expect(queries[0].parameters).toEqual(["order-1", kind, "ops", "New customer request"]);
    },
  );

  it("keeps the current ID when refreshing an open shortage", async () => {
    const { db, queries } = queryRecorder();
    await ensureTask(db, "order-1", "shortage", "No dates left");
    expect(queries[0].sql).not.toContain("gen_random_uuid");
    expect(queries[0].sql).not.toContain("Previous request at");
    expect(queries[0].parameters).toEqual(["order-1", "shortage", "ops", "No dates left"]);
  });
});
