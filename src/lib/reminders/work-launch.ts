import { addDays, toSgDate, type SgDate } from "@/lib/leads/sg-date";

import type {
  ReminderWorkActivationAnchor,
  ReminderWorkActivationBasis,
} from "./work-types";

export function reminderWorkActivationAnchor(args: {
  firstActivationAt: Date | string;
  basis: ReminderWorkActivationBasis;
}): ReminderWorkActivationAnchor {
  const instant =
    args.firstActivationAt instanceof Date
      ? args.firstActivationAt
      : new Date(args.firstActivationAt);
  const firstActivationOn = toSgDate(instant);
  return {
    firstActivationAt: instant.toISOString(),
    firstActivationOn,
    historicalConsultationCutoffOn: addDays(firstActivationOn, -30),
    basis: args.basis,
  };
}

export function hypotheticalActivationInstant(args: {
  today: SgDate;
  now?: Date;
}): Date {
  const now = args.now ?? new Date();
  if (toSgDate(now) === args.today) return now;
  const singaporeTime = new Date(now.getTime() + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(11, 23);
  return new Date(`${args.today}T${singaporeTime}+08:00`);
}
