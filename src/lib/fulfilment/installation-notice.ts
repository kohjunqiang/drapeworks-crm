import "server-only";

import type { Kysely } from "kysely";

import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import {
  toSgDate,
  todayInSingapore,
  type SgDate,
} from "@/lib/leads/sg-date";
import { earliestCustomerInstallationNoticeDate } from "./installation-notice-date";
import {
  CUSTOMER_INSTALLATION_NOTICE_MAX_DAYS,
  CUSTOMER_INSTALLATION_NOTICE_MIN_DAYS,
} from "./installation-notice-validation";

export class InstallationNoticeInputError extends Error {}
export class InstallationNoticeSettingsError extends Error {}

type InstallationNoticeExecutor = Pick<Kysely<DB>, "selectFrom">;

export type CustomerInstallationAppointmentSource = {
  /** Server-owned loader. It is called fresh by every filter/confirmation. */
  loadCurrentDate: () => Promise<unknown>;
};

export type CustomerInstallationCheckBase = {
  today: SgDate;
  noticeDays: number;
  noticeEarliestDate: SgDate;
  minimumDate: SgDate;
  minimumSource: "customer_notice" | "independent";
};

type TargetDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: "before_minimum" | "reschedule_locked";
      message: string;
      contactTeam: true;
    };

export type CustomerInstallationCheck = CustomerInstallationCheckBase &
  (TargetDecision | {
      allowed: false;
      code: "invalid_date";
      message: string;
      contactTeam: false;
    });

export type CustomerInstallationCandidateEvaluation = { date: SgDate } & TargetDecision;

export type CustomerInstallationCandidateFilter = CustomerInstallationCheckBase & {
  rescheduleLocked: boolean;
  candidates: CustomerInstallationCandidateEvaluation[];
  availableDates: SgDate[];
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDate(value: unknown, label: string): SgDate {
  if (typeof value !== "string") {
    throw new InstallationNoticeInputError(`${label} must be an ISO date`);
  }
  if (!ISO_DATE.test(value)) {
    throw new InstallationNoticeInputError(`${label} must use YYYY-MM-DD`);
  }
  const date = new Date(value + "T00:00:00Z");
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new InstallationNoticeInputError(`${label} is not a calendar date`);
  }
  return value;
}

function assertNoticeDays(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < CUSTOMER_INSTALLATION_NOTICE_MIN_DAYS ||
    value > CUSTOMER_INSTALLATION_NOTICE_MAX_DAYS
  ) {
    throw new InstallationNoticeSettingsError(
      "Customer installation notice is not configured correctly",
    );
  }
  return value;
}

/** Read the singleton setting fresh. A missing or malformed row is closed, never a default-open. */
export async function readCustomerInstallationNoticeDays(
  executor: InstallationNoticeExecutor = db,
): Promise<number> {
  const row = await executor
    .selectFrom("installation_booking_settings")
    .select("customer_notice_days")
    .where("singleton", "=", true)
    .executeTakeFirst();
  if (!row) {
    throw new InstallationNoticeSettingsError(
      "Customer installation notice is not initialized",
    );
  }
  return assertNoticeDays(row.customer_notice_days);
}

function asTrustedInstant(value: unknown): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  throw new InstallationNoticeInputError(
    "Server appointment time is not a valid timestamp",
  );
}

/**
 * Server-trusted appointment source for one order. Future customer endpoints
 * resolve the order server-side and pass this source; the policy never accepts
 * a client-supplied current appointment or an override notice value.
 */
export function orderInstallationAppointmentSource(
  orderId: string,
  executor: InstallationNoticeExecutor = db,
): CustomerInstallationAppointmentSource {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
    throw new InstallationNoticeInputError("Order id must be a UUID");
  }
  return {
    async loadCurrentDate() {
      const row = await executor
        .selectFrom("fulfilment_arrangements")
        .select("scheduled_at")
        .where("order_id", "=", orderId)
        .where("cancelled_at", "is", null)
        .executeTakeFirst();
      return row ? toSgDate(asTrustedInstant(row.scheduled_at)) : null;
    },
  };
}

function noticeWords(days: number): string {
  return days === 1 ? "1 full calendar day" : `${days} full calendar days`;
}

function minimumMessage(
  source: "customer_notice" | "independent",
  minimumDate: SgDate,
  noticeDays: number,
): string {
  if (source === "independent") {
    return `This installation cannot be booked before ${minimumDate}. Contact the Drapeworks team if you need help.`;
  }
  return `Customer installation bookings need at least ${noticeWords(noticeDays)} of notice. Choose ${minimumDate} or a later date. Contact the Drapeworks team if you need help.`;
}

type ServerContext = {
  limits: CustomerInstallationCheckBase;
  rescheduleLocked: boolean;
};

function evaluateTarget({ limits, rescheduleLocked }: ServerContext, targetDate: SgDate): TargetDecision {
  if (rescheduleLocked) {
    return {
      allowed: false,
      code: "reschedule_locked",
      message: "This installation is too close to change online. Contact the Drapeworks team to reschedule.",
      contactTeam: true,
    };
  }

  if (targetDate < limits.minimumDate) {
    return {
      allowed: false,
      code: "before_minimum",
      message: minimumMessage(limits.minimumSource, limits.minimumDate, limits.noticeDays),
      contactTeam: true,
    };
  }

  return { allowed: true };
}

type ServerContextInput = {
  appointmentSource: CustomerInstallationAppointmentSource;
  independentMinimumDate?: unknown;
};

async function loadServerContext(
  input: ServerContextInput,
  executor: InstallationNoticeExecutor,
): Promise<ServerContext> {
  const [noticeDays, rawCurrentDate] = await Promise.all([
    readCustomerInstallationNoticeDays(executor),
    input.appointmentSource.loadCurrentDate(),
  ]);
  // Read the Singapore date after the awaited server inputs so every call uses
  // the current call-time date, including a call straddling Singapore midnight.
  const today = parseIsoDate(todayInSingapore(), "Singapore today");
  const noticeEarliestDate = earliestCustomerInstallationNoticeDate(today, noticeDays);
  const currentAppointmentDate = rawCurrentDate === null
    ? null
    : parseIsoDate(rawCurrentDate, "Server current appointment date");
  const independentMinimumDate = input.independentMinimumDate == null
    ? null
    : parseIsoDate(input.independentMinimumDate, "Independent minimum date");
  const useIndependentMinimum = independentMinimumDate !== null && independentMinimumDate > noticeEarliestDate;

  return {
    limits: {
      today,
      noticeDays,
      noticeEarliestDate,
      minimumDate: useIndependentMinimum ? independentMinimumDate : noticeEarliestDate,
      minimumSource: useIndependentMinimum ? "independent" : "customer_notice",
    },
    rescheduleLocked: currentAppointmentDate !== null && currentAppointmentDate < noticeEarliestDate,
  };
}

/** Filter server-supplied candidate dates. The output can only remove candidates, never add or synthesize one. */
export async function filterCustomerInstallationCandidateDates(input: {
  candidateDates: readonly unknown[];
  appointmentSource: CustomerInstallationAppointmentSource;
  independentMinimumDate?: unknown;
}, executor: InstallationNoticeExecutor = db): Promise<CustomerInstallationCandidateFilter> {
  const candidateDates = input.candidateDates.map((date, index) =>
    parseIsoDate(date, `Candidate date ${index + 1}`),
  );
  const context = await loadServerContext(input, executor);
  const candidates = candidateDates.map((date) => ({ date, ...evaluateTarget(context, date) }));
  return {
    ...context.limits,
    rescheduleLocked: context.rescheduleLocked,
    candidates,
    availableDates: candidates
      .filter((candidate) => candidate.allowed)
      .map((candidate) => candidate.date),
  };
}

/** Fresh submit-time check. The setting and server appointment are re-read on every call; no notice override input exists. */
export async function confirmCustomerInstallationDate(input: {
  targetDate: unknown;
  appointmentSource: CustomerInstallationAppointmentSource;
  independentMinimumDate?: unknown;
}, executor: InstallationNoticeExecutor = db): Promise<CustomerInstallationCheck> {
  const context = await loadServerContext(input, executor);
  let targetDate: SgDate;
  try {
    targetDate = parseIsoDate(input.targetDate, "Installation date");
  } catch (error) {
    if (!(error instanceof InstallationNoticeInputError)) throw error;
    return {
      ...context.limits,
      allowed: false,
      code: "invalid_date",
      message: "Choose a valid installation date in YYYY-MM-DD format.",
      contactTeam: false,
    };
  }
  return { ...context.limits, ...evaluateTarget(context, targetDate) };
}
