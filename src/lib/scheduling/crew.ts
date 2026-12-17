import "server-only";

import { createHash } from "node:crypto";

import { sql, type Kysely } from "kysely";

import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { todayInSingapore } from "@/lib/leads/sg-date";

import { requirePortal } from "./auth";
import { jobsFor, readRules } from "./capacity";
import { fits, type Rules, type Slot } from "./rules";

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const INVALID_SESSION_ERROR = "Invalid installation portal session";

type StoredShift = Slot & { available: boolean };

type RevisionJob = Slot & { minutes: number; orderId: string };

function invalidSession(error: unknown): boolean {
  return error instanceof Error && error.message === INVALID_SESSION_ERROR;
}

export function crewMonthStart(month: string): string {
  return `${month}-01`;
}

export function addCrewMonths(month: string, count: number): string {
  const [year, monthNumber] = month.split("-").map(Number);
  const index = year * 12 + monthNumber - 1 + count;
  const nextYear = Math.floor(index / 12);
  const nextMonth = (index % 12) + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}`;
}

export function crewMonthEnd(month: string): string {
  const [year, monthNumber] = month.split("-").map(Number);
  const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return `${month}-${String(days).padStart(2, "0")}`;
}

export function crewMonthInRange(month: string, today: string): boolean {
  const current = today.slice(0, 7);
  return MONTH_PATTERN.test(month) && month >= current && month <= addCrewMonths(current, 12);
}

export function crewMonthSlots(month: string): Slot[] {
  const [year, monthNumber] = month.split("-").map(Number);
  const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const slots: Slot[] = [];

  for (let day = 1; day <= days; day += 1) {
    const date = `${month}-${String(day).padStart(2, "0")}`;
    const dayOfWeek = new Date(Date.UTC(year, monthNumber - 1, day)).getUTCDay();
    if (dayOfWeek === 0) continue;
    slots.push({ date, session: "am" }, { date, session: "pm" });
  }

  return slots;
}

export function crewSlotKey(slot: Slot): string {
  return `${slot.date}\0${slot.session}`;
}

function sortSlots<T extends Slot>(slots: T[]): T[] {
  return [...slots].sort((left, right) => {
    const byDate = left.date.localeCompare(right.date);
    if (byDate !== 0) return byDate;
    return left.session.localeCompare(right.session);
  });
}

export function crewBufferBlockedSlots(
  jobs: Array<Slot & { minutes: number }>,
  rules: Rules,
): Slot[] {
  const minimumMinutes = Math.min(
    rules.blindMinutes,
    rules.singleMinutes,
    rules.doubleMinutes,
    rules.meshMinutes,
    rules.trackOnlyMinutes,
  );
  const booked = new Set(jobs.map(crewSlotKey));
  const blocked = new Map<string, Slot>();
  for (const job of jobs) {
    const slot: Slot = { date: job.date, session: job.session === "am" ? "pm" : "am" };
    const key = crewSlotKey(slot);
    if (!booked.has(key) && !fits(slot, minimumMinutes, jobs, rules)) {
      blocked.set(key, slot);
    }
  }
  return sortSlots([...blocked.values()]);
}

export function crewStateRevision(
  crewId: string,
  month: string,
  shifts: StoredShift[],
  jobs: RevisionJob[],
  blocked: Slot[],
): string {
  const canonicalShifts = sortSlots(shifts).map((shift) => ({
    date: shift.date,
    session: shift.session,
    available: shift.available,
  }));
  const canonicalJobs = sortSlots(jobs).map((job) => ({
    date: job.date,
    session: job.session,
    minutes: job.minutes,
    orderId: job.orderId,
  }));

  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        crewId,
        month,
        shifts: canonicalShifts,
        jobs: canonicalJobs,
        blocked: sortSlots(blocked),
      }),
    )
    .digest("hex");
}

export async function readCrewShifts(
  trx: Kysely<DB>,
  crewId: string,
  month: string,
): Promise<StoredShift[]> {
  const rows = await trx
    .selectFrom("installation_shifts")
    .select([
      sql<string>`installation_shifts.date::text`.as("date"),
      "session",
      "available",
    ])
    .where("crew_id", "=", crewId)
    .where("date", ">=", sql<Date>`${crewMonthStart(month)}::date`)
    .where("date", "<=", sql<Date>`${crewMonthEnd(month)}::date`)
    .execute();

  return rows.flatMap(({ date, session, available }): StoredShift[] =>
    session === "am" || session === "pm" ? [{ date, session, available }] : [],
  );
}

/**
 * Load the crew portal month. Missing rows mean the crew has not published an
 * explicit override, so the editable calendar opens that session by default;
 * capacity still treats only persisted `available=true` rows as published.
 */
export async function getCrewView(token: string, month: string) {
  if (!MONTH_PATTERN.test(month)) return null;
  const today = todayInSingapore();
  if (!crewMonthInRange(month, today)) return null;

  try {
    return await db.transaction().execute(async (trx) => {
      const portal = await requirePortal(trx, token, "crew");
      const crew = await trx
        .selectFrom("installation_crews")
        .select(["name"])
        .where("id", "=", portal.crewId)
        .executeTakeFirst();
      if (!crew) return null;

      const storedShifts = await readCrewShifts(trx, portal.crewId, month);
      const rules = await readRules(trx);
      const jobs = await jobsFor(
        trx,
        portal.crewId,
        crewMonthStart(month),
        crewMonthEnd(month),
      );
      const blocked = crewBufferBlockedSlots(jobs, rules);

      const storedByKey = new Map(
        storedShifts.map((shift) => [crewSlotKey(shift), shift]),
      );
      const shifts = crewMonthSlots(month).map((slot) => ({
        ...slot,
        available: storedByKey.get(crewSlotKey(slot))?.available ?? true,
        published: storedByKey.has(crewSlotKey(slot)),
      }));

      return {
        name: crew.name,
        month,
        today,
        revision: crewStateRevision(
          portal.crewId,
          month,
          storedShifts,
          jobs,
          blocked,
        ),
        shifts,
        jobs,
        blocked,
      };
    });
  } catch (error) {
    if (invalidSession(error)) return null;
    throw error;
  }
}
