"use server";

import { sql } from "kysely";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { db } from "@/lib/db/kysely";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { requirePortal } from "@/lib/scheduling/auth";
import { jobsFor, lockSchedule, readRules, ready } from "@/lib/scheduling/capacity";
import {
  crewBufferBlockedSlots,
  crewMonthEnd,
  crewMonthInRange,
  crewMonthSlots,
  crewMonthStart,
  crewSlotKey,
  crewStateRevision,
  readCrewShifts,
} from "@/lib/scheduling/crew";
import { refreshShortages } from "@/lib/scheduling/tasks";

const availabilitySchema = z.object({
  token: z.uuid(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  shifts: z.array(z.object({
    date: z.iso.date(),
    session: z.enum(["am", "pm"]),
    available: z.boolean(),
  }).strict()).max(62),
}).strict();

class AvailabilityError extends Error {}

export async function submitCrew(input: unknown): Promise<
  { ok: true; data: string } | { ok: false; error: string }
> {
  const parsed = availabilitySchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the availability entries and try again." };

  const { token, month, revision, shifts } = parsed.data;
  const monthSlots = crewMonthSlots(month);
  const monthKeys = new Set(monthSlots.map(crewSlotKey));
  const submitted = new Map(shifts.map((shift) => [crewSlotKey(shift), shift]));
  if (submitted.size !== shifts.length || [...submitted.keys()].some((key) => !monthKeys.has(key))) {
    return { ok: false, error: "Check the dates for this month and try again." };
  }

  try {
    await db.transaction().execute(async (trx) => {
      await lockSchedule(trx);
      if (!(await ready(trx))) throw new AvailabilityError("Availability is temporarily unavailable.");
      const { crewId } = await requirePortal(trx, token, "crew");
      const today = todayInSingapore();
      if (!crewMonthInRange(month, today)) throw new AvailabilityError("Choose a month in the next year.");

      const stored = await readCrewShifts(trx, crewId, month);
      const jobs = await jobsFor(trx, crewId, crewMonthStart(month), crewMonthEnd(month));
      const rules = await readRules(trx);
      const blocked = crewBufferBlockedSlots(jobs, rules);
      if (revision !== crewStateRevision(crewId, month, stored, jobs, blocked)) {
        throw new AvailabilityError("Availability or jobs changed. Review the refreshed month and submit again.");
      }

      const locked = new Set([...jobs, ...blocked].map(crewSlotKey));
      const editable = monthSlots.filter((slot) => slot.date >= today && !locked.has(crewSlotKey(slot)));
      const rows = editable.map((slot) => {
        const shift = submitted.get(crewSlotKey(slot));
        if (!shift) throw new AvailabilityError("Include all editable sessions for the month.");
        return { crew_id: crewId, date: shift.date, session: shift.session, available: shift.available };
      });
      if (rows.length === 0) return;
      await trx
        .insertInto("installation_shifts")
        .values(rows)
        .onConflict((conflict) => conflict.columns(["crew_id", "date", "session"]).doUpdateSet((ref) => ({
          available: ref.ref("excluded.available"),
          updated_at: sql<Date>`now()`,
        })))
        .execute();
      await refreshShortages(trx);
    });
  } catch (error) {
    if (error instanceof AvailabilityError) return { ok: false, error: error.message };
    if (error instanceof Error && error.message === "Invalid installation portal session") {
      return { ok: false, error: "Your secure session expired. Unlock the portal again to continue." };
    }
    return { ok: false, error: "We couldn’t submit the month. Your draft is still here. Please try again." };
  }

  revalidatePath(`/crew/${token}`);
  revalidatePath("/installations");
  return { ok: true, data: "Availability submitted." };
}
