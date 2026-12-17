"use client";

import { ArrowRight, CalendarCheck, CalendarDays, ChevronDown, Clock3, LockKeyhole, MessageSquare } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { useForm } from "react-hook-form";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { bookCustomer, requestCustomer } from "@/lib/actions/customer-booking";
import { addDays, diffSgDays } from "@/lib/leads/sg-date";
import { appointmentClockTime, arrivalWindow } from "@/lib/scheduling/appointment-label";
import type { getCustomerView } from "@/lib/scheduling/customer";
import type { Session, Slot } from "@/lib/scheduling/rules";

type View = NonNullable<Awaited<ReturnType<typeof getCustomerView>>>;
type RequestKind = "preferences" | "reschedule";

const arrivalPeriod: Record<Session, string> = { am: "Morning", pm: "Afternoon" };
const fullDate = new Intl.DateTimeFormat("en-SG", {
  day: "numeric", month: "long", weekday: "long", year: "numeric", timeZone: "UTC",
});
const shortDate = new Intl.DateTimeFormat("en-SG", {
  day: "numeric", month: "short", timeZone: "UTC",
});
const weekday = new Intl.DateTimeFormat("en-SG", { weekday: "short", timeZone: "UTC" });
const month = new Intl.DateTimeFormat("en-SG", { month: "short", timeZone: "UTC" });
const surface = "rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6";
const primary = "min-h-11 bg-teal-700 px-4 text-white hover:bg-teal-800";
const outline = "min-h-11 whitespace-normal border-slate-200 bg-white px-4 text-slate-800 hover:bg-slate-50";

function calendarDate(date: string) {
  return new Date(date + "T00:00:00Z");
}

function AppointmentDetails({ slot }: { slot: Slot & { time?: string } }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <p className="font-semibold text-slate-900">
        <time dateTime={slot.date}>{fullDate.format(calendarDate(slot.date))}</time>
      </p>
      <p className="flex items-center gap-2 text-sm text-slate-600">
        <Clock3 aria-hidden="true" className="size-4 shrink-0 text-teal-700" />
        {slot.time
          ? `Scheduled at ${appointmentClockTime(slot.time)} Singapore time`
          : `${arrivalPeriod[slot.session]} arrival · ${arrivalWindow(slot.session)}`}
      </p>
    </div>
  );
}

function ArrivalOptions({
  start, end, byDate, selected, onSelect,
}: {
  start: string;
  end: string;
  byDate: Map<string, Slot[]>;
  selected: Slot | null;
  onSelect: (slot: Slot) => void;
}) {
  const weekCount = Math.ceil((diffSgDays(start, end) + 1) / 7);
  const weeks = Array.from({ length: weekCount }, (): string[] => []);
  for (const date of [...byDate.keys()].sort()) {
    const index = Math.floor(diffSgDays(start, date) / 7);
    if (date >= start && date <= end) weeks[index].push(date);
  }

  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="mb-1 text-lg font-semibold tracking-tight text-slate-900">
        Choose an arrival window
      </legend>
      <p className="text-sm text-slate-600">All times are in Singapore time.</p>
      {weeks.map((dates, index) => {
        const first = addDays(start, index * 7);
        const weekEnd = addDays(first, 6);
        const last = weekEnd > end ? end : weekEnd;
        return (
          <details key={first} open className="group rounded-xl border border-slate-200">
            <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 rounded-xl bg-slate-50 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
              <ChevronDown aria-hidden="true" className="size-4 text-teal-700 group-open:rotate-180" />
              <span className="font-semibold text-slate-800">
                {shortDate.format(calendarDate(first))}
                {first !== last && ` – ${shortDate.format(calendarDate(last))}`}
              </span>
              <span className="ml-auto text-slate-600">
                {dates.length ? `${dates.length} ${dates.length === 1 ? "date" : "dates"} available` : "No dates available"}
              </span>
            </summary>
            <div className="space-y-2 border-t border-slate-200 p-2 sm:p-3">
              {dates.length === 0 && (
                <p className="px-1 py-1 text-sm text-slate-600">No arrival windows this week.</p>
              )}
              {dates.map((date) => {
                const day = calendarDate(date);
                return (
                  <div
                    key={date}
                    role="group"
                    aria-label={fullDate.format(day)}
                    className="grid grid-cols-[3rem_minmax(0,1fr)] items-center gap-2 rounded-lg border border-slate-100 p-2 sm:grid-cols-[4rem_minmax(0,1fr)] sm:gap-3"
                  >
                    <time dateTime={date} aria-hidden="true" className="border-r border-slate-200 pr-1 text-center text-xs text-slate-600">
                      {weekday.format(day)}
                      <span className="block text-xl leading-tight font-semibold tabular-nums text-slate-900">{day.getUTCDate()}</span>
                      {month.format(day)}
                    </time>
                    <div className="grid gap-2 min-[480px]:grid-cols-2">
                      {byDate.get(date)?.map((slot) => (
                        <label
                          key={slot.session}
                          className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-2.5 py-1.5 hover:border-teal-500 focus-within:ring-2 focus-within:ring-teal-600 has-checked:border-teal-600 has-checked:bg-teal-50 only:col-span-full"
                        >
                          <input
                            type="radio"
                            name="arrival"
                            aria-label={`${fullDate.format(day)}, ${arrivalPeriod[slot.session]}, ${arrivalWindow(slot.session)}`}
                            className="size-4 shrink-0 accent-teal-700"
                            checked={selected?.date === date && selected.session === slot.session}
                            onChange={() => onSelect(slot)}
                          />
                          <span className="block min-w-0 text-sm">
                            <span className="block font-semibold text-slate-900">{arrivalWindow(slot.session)}</span>
                            <span className="block text-xs text-slate-600">{arrivalPeriod[slot.session]}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </details>
        );
      })}
    </fieldset>
  );
}

function BookingRequest({
  token, kind, start, end, busy, onSubmitted,
}: {
  token: string;
  kind: RequestKind;
  start: string | null;
  end: string | null;
  busy: boolean;
  onSubmitted: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const { register, handleSubmit, reset, formState: { isSubmitting } } = useForm({
    defaultValues: { date1: "", date2: "", note: "" },
  });
  const changing = kind === "reschedule";

  const submit = handleSubmit(async ({ date1, date2, note }) => {
    setError("");
    const dates = [...new Set([date1, date2].filter(Boolean))];
    try {
      const result = await requestCustomer({ token, kind, dates, note: note.trim() });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onSubmitted(result.data);
      setOpen(false);
      reset();
    } catch {
      setError("We couldn’t send your request. Please try again.");
    }
  });

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (isSubmitting) return;
      setOpen(next);
      if (!next) {
        reset();
        setError("");
      }
    }}>
      <DialogTrigger render={<Button variant="outline" className={outline} disabled={busy} />}>
        {changing ? "Request a new time" : "Share preferred dates"}
      </DialogTrigger>
      <DialogContent showCloseButton={false} aria-busy={isSubmitting} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-lg font-semibold">
            {changing ? "Request a new time" : "Share preferred dates"}
          </DialogTitle>
          <DialogDescription className="text-slate-600">
            {changing
              ? "Your current appointment stays confirmed while our team reviews your request."
              : "Tell us which weekdays or arrival times work for you."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          {start && end && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="preferred-day">Preferred day</Label>
                <Input id="preferred-day" type="date" min={start} max={end} className="min-h-11" {...register("date1")} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="alternative-day">Alternative day</Label>
                <Input id="alternative-day" type="date" min={start} max={end} className="min-h-11" {...register("date2")} />
              </div>
              <p className="text-xs text-slate-600 sm:col-span-2">
                Dates are optional. Choose weekdays from {fullDate.format(calendarDate(start))} through {fullDate.format(calendarDate(end))}.
              </p>
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="booking-note">Notes</Label>
            <Textarea id="booking-note" placeholder="For example, mornings work best" aria-describedby="booking-note-hint" {...register("note")} />
            <p id="booking-note-hint" className="text-xs text-slate-600">Send a blank request to ask us to get in touch.</p>
          </div>
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button type="button" variant="outline" className={outline} disabled={isSubmitting} />}>
              Cancel
            </DialogClose>
            <Button type="submit" className={primary} disabled={isSubmitting}>
              {isSubmitting ? "Sending…" : "Send request"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CustomerBooking({ token, view }: { token: string; view: View }) {
  const router = useRouter();
  const [busy, startTransition] = useTransition();
  const [changing, setChanging] = useState(false);
  const [selected, setSelected] = useState<Slot | null>(null);
  const [review, setReview] = useState<{ slot: Slot; booking: View["offer"]["booking"] } | null>(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const feedbackRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (feedback) feedbackRef.current?.focus();
  }, [feedback]);

  const { booking, locked, reason, slots, start, end, work } = view.offer;
  const currentVersion = booking?.version ?? null;
  const byDate = new Map<string, Slot[]>();
  for (const slot of slots) {
    const dateSlots = byDate.get(slot.date) ?? [];
    dateSlots.push(slot);
    byDate.set(slot.date, dateSlots);
  }
  const canChoose = !locked && start !== null && end !== null && byDate.size > 0;
  const canRequest = !locked && work.route === "crew" && reason !== "order_not_ready";
  const validChoice = selected && slots.some((slot) => slot.date === selected.date && slot.session === selected.session);

  function submitBooking() {
    if (!review || busy) return;
    const { slot } = review;
    const version = review.booking?.version ?? null;
    if (version !== currentVersion || locked) {
      setReview(null);
      setSelected(null);
      setError("Your appointment or available windows have changed. Please review the latest options.");
      return;
    }
    setError("");
    setFeedback("");
    startTransition(async () => {
      try {
        const result = await bookCustomer({ token, ...slot, version });
        if (result.ok) {
          setFeedback(result.data);
          setChanging(false);
        } else {
          setError(result.error);
        }
      } catch {
        setError("We couldn’t confirm the appointment. Check your booking and try again.");
      }
      setSelected(null);
      setReview(null);
      router.refresh();
    });
  }

  return (
    <article className="space-y-4 sm:space-y-5">
      <header className="overflow-hidden rounded-2xl bg-teal-950 text-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-white/15 px-4 py-3 sm:px-6">
          <span className="flex items-center gap-2 text-sm font-semibold">
            <CalendarDays aria-hidden="true" className="size-4 text-teal-200" />
            Drapeworks
          </span>
          <span className="max-w-full break-words rounded-md bg-white/10 px-2.5 py-1 text-xs text-teal-50">Order {view.reference}</span>
        </div>
        <div className="space-y-1.5 px-4 py-5 sm:px-6">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Your installation</h1>
          <p className="text-sm text-teal-100">
            {view.summary}
            {booking ? <span> · Booked for {booking.durationMinutes} min</span>
              : work.minutes > 0 && <span> · About {work.minutes} min</span>}
          </p>
        </div>
      </header>

      {feedback && (
        <p ref={feedbackRef} role="status" tabIndex={-1} className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 text-sm font-medium text-teal-900">{feedback}</p>
      )}

      {booking && (
        <section className={`${surface} space-y-3`} aria-labelledby="confirmed-heading">
          <h2 id="confirmed-heading" className="flex items-center gap-2 text-lg font-semibold text-slate-900">
            <CalendarCheck aria-hidden="true" className="size-5 text-teal-700" />
            Appointment confirmed
          </h2>
          <AppointmentDetails slot={booking} />
          {locked && (
            <p className="flex items-start gap-2 rounded-lg bg-slate-100 px-3 py-2.5 text-sm text-slate-700">
              <LockKeyhole aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              This appointment is too close to change online. Contact our team for help.
            </p>
          )}
          {canChoose && !changing && (
            <Button variant="outline" className={outline} disabled={busy} onClick={() => setChanging(true)}>
              Choose a new arrival window
            </Button>
          )}
        </section>
      )}

      {view.pending.includes("reschedule") && (
        <section className={`${surface} space-y-1.5`}>
          <h2 className="font-semibold text-slate-900">Reschedule requested</h2>
          <p className="text-sm text-slate-600">
            {booking
              ? "Our team will follow up about your request. Your current appointment is confirmed."
              : "Our team will follow up about your request."}
          </p>
        </section>
      )}
      {view.pending.includes("preferences") && (
        <section className={`${surface} space-y-1.5`}>
          <h2 className="font-semibold text-slate-900">Preferences received</h2>
          <p className="text-sm text-slate-600">
            {booking
              ? "Our team has your preferences. Your appointment is confirmed."
              : "Our team will follow up to help arrange your installation."}
          </p>
        </section>
      )}

      {canChoose && (!booking || changing) && start && end && (
        <section className={`${surface} space-y-4`} aria-label="Available arrival windows">
          {byDate.size === 1 && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">
              <strong className="block font-semibold">Limited availability</strong>
              One date is available. Choose an arrival window or share your preferred dates.
            </p>
          )}
          <ArrivalOptions
            start={start}
            end={end}
            byDate={byDate}
            selected={selected}
            onSelect={(slot) => {
              setError("");
              setSelected(slot);
            }}
          />
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          <Dialog
            open={review !== null}
            onOpenChange={(open) => {
              if (open && validChoice && selected) setReview({ slot: selected, booking });
              if (!open && !busy) setReview(null);
            }}
          >
            <DialogTrigger
              render={<Button className={`${primary} w-full sm:w-auto`} />}
              disabled={!validChoice || busy}
            >
              Review {booking ? "new" : "selected"} arrival window
              <ArrowRight aria-hidden="true" />
            </DialogTrigger>
            {review && (
              <DialogContent showCloseButton={false} aria-busy={busy} className="sm:max-w-md">
                <DialogHeader>
                  <DialogTitle className="text-lg font-semibold">
                    {review.booking ? "Confirm new appointment" : "Confirm appointment"}
                  </DialogTitle>
                  <DialogDescription>
                    {review.booking
                      ? "Confirming this window will replace your current appointment."
                      : "Check your arrival window before confirming."}
                  </DialogDescription>
                </DialogHeader>
                {review.booking && (
                  <div className="space-y-1 rounded-xl border border-slate-200 p-3">
                    <p className="text-xs font-medium text-slate-600">Current appointment</p>
                    <AppointmentDetails slot={review.booking} />
                  </div>
                )}
                <div className="rounded-xl border border-teal-100 bg-teal-50 p-3">
                  {review.booking && <p className="mb-1 text-xs font-medium text-teal-800">New appointment</p>}
                  <AppointmentDetails slot={review.slot} />
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                  <DialogClose render={<Button variant="outline" className={outline} disabled={busy} />}>Go back</DialogClose>
                  <Button className={primary} onClick={submitBooking} disabled={busy}>
                    {busy ? "Confirming…" : "Confirm appointment"}
                  </Button>
                </div>
              </DialogContent>
            )}
          </Dialog>
        </section>
      )}

      {error && (!canChoose || (booking && !changing)) && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>
      )}

      {!locked && (
        <section className={`${surface} space-y-3`} aria-labelledby="booking-help">
          <div className="space-y-1.5">
            <h2 id="booking-help" className="flex items-center gap-2 font-semibold text-slate-900">
              <MessageSquare aria-hidden="true" className="size-4 text-teal-700" />
              {booking
                ? changing && !canChoose ? "No replacement windows available" : "Need to change your appointment?"
                : canChoose
                  ? "Need another date?"
                  : work.route === "none" ? "No installation required" : "No arrival windows available"}
            </h2>
            <p className="text-sm text-slate-600">
              {booking
                ? "Our team can help arrange a new time."
                : work.route === "none"
                  ? "Contact our team if you have any questions about your order."
                  : canChoose
                    ? "Tell us what works for you and our team will follow up."
                    : "Our team will be in touch to help arrange your installation."}
            </p>
          </div>
          {canRequest && (
            <BookingRequest
              key={booking ? "reschedule" : "preferences"}
              token={token}
              kind={booking ? "reschedule" : "preferences"}
              start={start}
              end={end}
              busy={busy}
              onSubmitted={(message) => {
                setError("");
                setFeedback(message);
                router.refresh();
              }}
            />
          )}
        </section>
      )}
    </article>
  );
}
