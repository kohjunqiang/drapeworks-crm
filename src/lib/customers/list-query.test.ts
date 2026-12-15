import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from "kysely";
import { describe, expect, it } from "vitest";

import { customerJobCountSql } from "./list-query";

const db = new Kysely<Record<string, never>>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} });

describe("customerJobCountSql", () => {
  it("counts submitted jobs only", () => {
    const compiled = sql`select ${customerJobCountSql()} as job_count from public.customers c`.compile(db);

    expect(compiled.sql).toContain("select count(*) from public.orders o");
    expect(compiled.sql).toContain("not o.is_draft");
    expect(compiled.parameters).toEqual([]);
  });
});
