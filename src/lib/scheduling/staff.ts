import "server-only";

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
export async function assertStaffBookingCompatible(
  trx: Kysely<DB>,
  input: {
    orderId: string;
    date: string;
    time: string;
    durationMinutes: number;
  },
): Promise<void> {
  const work = await workFor(trx, input.orderId);
  if (work.route === "jason") return;

  const arrangement = await trx
    .selectFrom("fulfilment_arrangements")
    .select("installation_crew_id")
    .where("order_id", "=", input.orderId)
    .executeTakeFirst();
  const crewId = arrangement?.installation_crew_id ?? DEFAULT_CREW;
  const rules = await readRules(trx);
  const jobs = await jobsFor(
    trx,
    crewId,
    input.date,
    input.date,
    input.orderId,
  );
  const session = staffSessionForTime(input.time);
  const minutes = staffConflictMinutes({
    workMinutes: work.minutes,
    durationMinutes: input.durationMinutes,
    session,
    time: input.time,
  });
  const conflict = staffBookingConflict({
    date: input.date,
    session,
    minutes,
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
