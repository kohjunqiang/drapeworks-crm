import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from "kysely";
import { describe, expect, it } from "vitest";

import type { AppointmentStatus, DB } from "@/lib/db/schema";
import { leadAppointmentCardsQuery, splitAppointmentCards } from "./appointment-cards";

const db = new Kysely<DB>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new DummyDriver(),
  createIntrospector: (instance) => new PostgresIntrospector(instance),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} });

describe("leadAppointmentCardsQuery", () => {
  it("scopes drafts to their own appointment and reads the current cycle plus resolvable earlier scheduled visits", () => {
    const compiled = leadAppointmentCardsQuery(db, "lead-1", 2).compile();
    expect(compiled.sql).toContain('"orders"."appointment_id" = "appointments"."id"');
    expect(compiled.sql).not.toContain('"orders"."lead_id" = "appointments"."lead_id"');
    expect(compiled.sql).toContain('"appointments"."cycle"');
    expect(compiled.parameters).toEqual([true, "lead-1", 2, "scheduled"]);
  });
});

describe("splitAppointmentCards", () => {
  const row = (id: string, cycle: number, status: AppointmentStatus) => ({ id, cycle, status });
  it("keeps earlier scheduled visits visible without making them the current appointment card", () => {
    const rows = [
      row("current-completed", 2, "completed"),
      row("earlier-scheduled", 1, "scheduled"),
      row("earlier-completed", 1, "completed"),
    ];
    expect(splitAppointmentCards(rows, 2)).toEqual({
      current: rows[0],
      earlierScheduled: [rows[1]],
    });
  });

  it("returns no current appointment when only an earlier scheduled visit exists", () => {
    const rows = [row("earlier-scheduled", 1, "scheduled")];
    expect(splitAppointmentCards(rows, 2)).toEqual({
      current: undefined,
      earlierScheduled: rows,
    });
  });
});
