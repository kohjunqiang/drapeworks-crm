import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Kysely } from "kysely";

import type { DB } from "@/lib/db/schema";

import {
  DEFAULT_CREW,
  jobsFor,
  readRules,
  workFor,
} from "./capacity";
import type { Job, Session } from "./rules";

const PM_START_MINUTES = 14 * 60;
const LATEST_AM_START_MINUTES = 11 * 60 + 30;
const AM_TO_PM_MINUTES = PM_START_MINUTES - LATEST_AM_START_MINUTES;

export type StaffDurationWarning = {
  estimatedMinutes: number;
  enteredMinutes: number;
  limitMinutes: number;
  confirmation: string;
};

function clockMinutes(time: string): number {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
}

export function staffSessionForTime(time: string): Session {
  return clockMinutes(time) < PM_START_MINUTES ? "am" : "pm";
}

/**
 * Capacity calculations treat 11:30 as the latest morning start. A later
 * manual start consumes the afternoon protection window too, so count that
 * overrun as additional occupied minutes. Earlier manual starts remain
 * conservative rather than gaining extra slack.
 */
export function staffConflictMinutes(input: {
  workMinutes: number;
  durationMinutes: number;
  session: Session;
  time: string;
}): number {
  const lateStart =
    input.session === "am"
      ? Math.max(0, clockMinutes(input.time) - LATEST_AM_START_MINUTES)
      : 0;
  return Math.max(input.workMinutes, input.durationMinutes) + lateStart;
}

function morningClearsAfternoon(
  minutes: number,
  bufferMinutes: number,
): boolean {
  return minutes + bufferMinutes <= AM_TO_PM_MINUTES;
}

export function staffBookingConflict(input: {
  date: string;
  session: Session;
  minutes: number;
  jobs: Job[];
  bufferMinutes: number;
}): "duplicate" | "incompatible" | null {
  const sameDayJobs = input.jobs.filter((job) => job.date === input.date);
  if (sameDayJobs.some((job) => job.session === input.session)) {
    return "duplicate";
  }

  if (
    input.session === "am" &&
    sameDayJobs.some((job) => job.session === "pm") &&
    !morningClearsAfternoon(input.minutes, input.bufferMinutes)
  ) {
    return "incompatible";
  }

  if (
    input.session === "pm" &&
    sameDayJobs.some(
      (job) =>
        job.session === "am" &&
        !morningClearsAfternoon(job.minutes, input.bufferMinutes),
    )
  ) {
    return "incompatible";
  }

  return null;
}

/**
 * Staff may override notice periods and unsubmitted/closed crew availability,
 * but still respect crew occupancy and the lunch and travel buffer. Existing
 * work without a crew assignment uses the same default as the crew calendar.
 */
export async function assessStaffBooking(
  trx: Kysely<DB>,
  input: {
    orderId: string;
    date: string;
    time: string;
    durationMinutes: number;
    actorId: string;
    arrangementVersion: string | null;
    confirmation?: string;
  },
): Promise<{ capacityMinutes: number; warning?: StaffDurationWarning }> {
  const rules = await readRules(trx);
  const work = await workFor(trx, input.orderId, rules);
  const session = staffSessionForTime(input.time);
  const capacityMinutes = Math.max(work.minutes, input.durationMinutes);

  if (work.route !== "jason") {
    const arrangement = await trx
      .selectFrom("fulfilment_arrangements")
      .select("installation_crew_id")
      .where("order_id", "=", input.orderId)
      .executeTakeFirst();
    const crewId = arrangement?.installation_crew_id ?? DEFAULT_CREW;
    const jobs = await jobsFor(trx, crewId, input.date, input.date, input.orderId);
    const conflict = staffBookingConflict({
      date: input.date,
      session,
      minutes: staffConflictMinutes({
        workMinutes: work.minutes,
        durationMinutes: input.durationMinutes,
        session,
        time: input.time,
      }),
      jobs,
      bufferMinutes: rules.bufferMinutes,
    });

    if (conflict === "duplicate") {
      throw new Error("The installation crew already has a booking in this session");
    }
    if (conflict === "incompatible") {
      throw new Error(
        "This installation does not leave enough lunch and travel time between the morning and afternoon bookings",
      );
    }
  }

  if (session === "am" || capacityMinutes <= rules.afternoonMaxMinutes) return { capacityMinutes };

  const secret = process.env.DATABASE_URL;
  if (!secret) throw new Error("Installation duration confirmation is unavailable");
  const confirmation = createHmac("sha256", secret)
    .update(JSON.stringify([
      "drapeworks-staff-duration-confirmation-v1",
      input.actorId, input.orderId, input.arrangementVersion, input.date, input.time,
      work.minutes, input.durationMinutes, rules.afternoonMaxMinutes,
    ]))
    .digest("hex");

  if (input.confirmation && timingSafeEqual(Buffer.from(input.confirmation, "hex"), Buffer.from(confirmation, "hex"))) {
    return { capacityMinutes };
  }

  return {
    capacityMinutes,
    warning: {
      estimatedMinutes: work.minutes,
      enteredMinutes: input.durationMinutes,
      limitMinutes: rules.afternoonMaxMinutes,
      confirmation,
    },
  };
}
