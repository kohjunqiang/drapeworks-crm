import { ATTEND_APPOINTMENT_STAGE, type FunnelStage, type LeadOutcome } from "@/lib/leads/funnel-types";
import { toSgDate } from "@/lib/leads/sg-date";

export type AppointmentSnapshotRestore = {
  funnelStage: FunnelStage;
  lastOutcome: LeadOutcome | null;
  nextActionDateText: string | null;
};

/**
 * A cancellation/no-show may restore the pre-booking snapshot only while the
 * lead still looks exactly like this booking's own write. Anything else — a
 * decline, a manual update, or a reopen into a new cycle — is newer information
 * and must not be overwritten. A snapshot whose prior stage was already Attend
 * Appointment is not a stage change at all, so there is nothing to restore.
 */
export function appointmentSnapshotRestore(args: {
  appointmentCycle: number | null;
  leadCycle: number;
  leadStage: FunnelStage | string;
  leadOutcome: LeadOutcome | string | null;
  leadActionDateText: string | null;
  scheduledAt: Date | string;
  stageBefore: FunnelStage | string | null;
  outcomeBefore: LeadOutcome | string | null;
  actionDateBeforeText: string | null;
}): AppointmentSnapshotRestore | null {
  if (!args.stageBefore || args.stageBefore === ATTEND_APPOINTMENT_STAGE) return null;
  if (args.appointmentCycle == null || args.appointmentCycle !== args.leadCycle) return null;
  if (args.leadStage !== ATTEND_APPOINTMENT_STAGE) return null;
  if (args.leadOutcome !== "Appointment Booked") return null;
  if (args.leadActionDateText !== toSgDate(new Date(args.scheduledAt))) return null;
  return {
    funnelStage: args.stageBefore as FunnelStage,
    lastOutcome: args.outcomeBefore as LeadOutcome | null,
    nextActionDateText: args.actionDateBeforeText,
  };
}
