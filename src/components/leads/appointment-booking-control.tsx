"use client";

import type { ComponentProps } from "react";

import { BookAppointmentDialog } from "@/components/leads/book-appointment-dialog";
import { EARLIER_SCHEDULED_BOOKING_REFUSAL } from "@/lib/leads/booking";

type AppointmentBookingControlProps = ComponentProps<typeof BookAppointmentDialog> & {
  blockedReason: string | null;
  hasEarlierScheduledAppointment: boolean;
  className?: string;
};

/**
 * The one-scheduled-appointment invariant is lead-wide, not enquiry-scoped:
 * an unresolved earlier visit replaces the booking control with the recovery
 * path until it is cancelled or marked no-show.
 */
export function AppointmentBookingControl({
  blockedReason,
  hasEarlierScheduledAppointment,
  className,
  ...dialogProps
}: AppointmentBookingControlProps) {
  const refusal = hasEarlierScheduledAppointment
    ? EARLIER_SCHEDULED_BOOKING_REFUSAL
    : blockedReason;
  if (refusal) {
    return <p className={`text-sm text-slate-500${className ? ` ${className}` : ""}`}>{refusal}</p>;
  }
  const dialog = <BookAppointmentDialog {...dialogProps}/>;
  return className ? <div className={className}>{dialog}</div> : dialog;
}
