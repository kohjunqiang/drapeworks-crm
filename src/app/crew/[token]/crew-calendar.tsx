"use client";

import { CalendarDays, ChevronLeft, ChevronRight, LockKeyhole } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { submitCrew } from "@/lib/actions/crew-availability";
import { addDays } from "@/lib/leads/sg-date";
import { appointmentClockTime, arrivalWindow } from "@/lib/scheduling/appointment-label";
import type { getCrewView } from "@/lib/scheduling/crew";
import type { Session, Slot } from "@/lib/scheduling/rules";

type View = NonNullable<Awaited<ReturnType<typeof getCrewView>>>;
type CrewJob = View["jobs"][number];

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const sessions: Session[] = ["am", "pm"];
const periods = { am: "Morning", pm: "Afternoon" };
const monthLabel = new Intl.DateTimeFormat("en-SG", { month: "long", year: "numeric", timeZone: "UTC" });
const dateLabel = new Intl.DateTimeFormat("en-SG", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const tealButton = "min-h-11 bg-teal-700 px-4 text-white hover:bg-teal-800";

function slotKey({ date, session }: Slot) {
  return `${date}:${session}`;
}

function calendarDate(date: string) {
  return new Date(date + "T00:00:00Z");
}

function displayDate(date: string) {
  return dateLabel.format(calendarDate(date));
}

export function CrewCalendar({ token, view, months }: { token: string; view: View; months: string[] }) {
  const router = useRouter();
  const [busy, startTransition] = useTransition();
  const [panel, setPanel] = useState<"availability" | "jobs">("availability");
  const [draft, setDraft] = useState<Record<string, boolean>>({});
  const [detail, setDetail] = useState<Slot | null>(null);
  const [nextMonth, setNextMonth] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; message: string } | null>(null);

  const jobsBySlot = new Map<string, CrewJob[]>();
  for (const job of view.jobs) {
    const key = slotKey(job);
    const group = jobsBySlot.get(key) ?? [];
    group.push(job);
    jobsBySlot.set(key, group);
  }
  const blocked = new Set(view.blocked.map(slotKey));
  const shifts = new Map(view.shifts.map((shift) => [slotKey(shift), shift]));
  const editable = view.shifts.filter((shift) =>
    shift.date >= view.today && !blocked.has(slotKey(shift)) && !jobsBySlot.has(slotKey(shift)),
  );
  const changed = editable.filter((shift) => (draft[slotKey(shift)] ?? shift.available) !== shift.available).length;
  const unsubmitted = editable.filter((shift) => !shift.published).length;

  useEffect(() => {
    if (!changed) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changed]);

  const currentIndex = months.indexOf(view.month);
  const first = view.month + "-01";
  const weekdayOffset = (calendarDate(first).getUTCDay() + 6) % 7;
  const lastDay = Number(view.shifts.at(-1)?.date.slice(-2) ?? 28);
  const weekCount = Math.ceil((weekdayOffset + lastDay) / 7);
  const weeks = Array.from({ length: weekCount }, (_, week) =>
    weekdays.map((_, column) => addDays(first, week * 7 + column - weekdayOffset)),
  ).filter((week) => week.some((date) => date.startsWith(view.month)));
  const activeJobs = detail ? jobsBySlot.get(slotKey(detail)) ?? [] : [];

  function navigateMonth(month: string) {
    setNextMonth(null);
    startTransition(() => router.push(`/crew/${token}?month=${month}`));
  }

  function changeMonth(month: string | undefined) {
    if (!month || month === view.month || busy) return;
    if (changed > 0) setNextMonth(month);
    else navigateMonth(month);
  }

  function publish() {
    if (busy || (!changed && !unsubmitted)) return;
    setNotice(null);
    startTransition(async () => {
      try {
        const result = await submitCrew({
          token,
          month: view.month,
          revision: view.revision,
          shifts: editable.map(({ date, session, available }) => ({
            date, session, available: draft[slotKey({ date, session })] ?? available,
          })),
        });
        if (result.ok) {
          setDraft({});
          setNotice({ error: false, message: result.data });
        } else {
          setNotice({ error: true, message: result.error });
        }
        router.refresh();
      } catch {
        setNotice({ error: true, message: "We couldn’t submit the month. Your draft is still here. Please try again." });
      }
    });
  }

  function renderSlot(date: string, session: Session) {
    const slot = { date, session };
    const key = slotKey(slot);
    const shift = shifts.get(key);
    const jobs = jobsBySlot.get(key);
    const past = date < view.today;
    const limited = blocked.has(key);
    const available = draft[key] ?? shift?.available ?? true;
    const pending = shift && (!shift.published || available !== shift.available);
    const label = `${displayDate(date)}, ${periods[session]}`;
    const cell = "grid min-h-11 w-full place-content-center rounded-md px-0.5 text-center text-[11px] leading-tight focus-visible:outline-2 focus-visible:outline-teal-700";
    const content = (state: string) => (
      <>
        <span className="font-semibold uppercase">{session}</span>
        <span>{state}</span>
      </>
    );

    if (jobs) {
      return (
        <button key={key} type="button" className={`${cell} bg-teal-700 text-white hover:bg-teal-800`} aria-label={`${label}, booked`} onClick={() => setDetail(slot)}>
          {content("Booked")}
        </button>
      );
    }
    if (past || limited || !shift) {
      return (
        <span key={key} aria-label={`${label}, ${past ? "past" : "blocked"}`} className={`${cell} bg-slate-100 text-slate-600`}>
          {content(past ? "Past" : "Locked")}
        </span>
      );
    }
    return (
      <button
        key={key}
        type="button"
        className={`${cell} border ${pending
          ? "border-amber-400 bg-amber-100 text-amber-950"
          : available
            ? "border-teal-200 bg-teal-50 text-teal-900 hover:border-teal-600"
            : "border-slate-300 bg-slate-100 text-slate-700 hover:border-slate-500"}`}
        aria-pressed={available}
        aria-label={`${label} availability${pending ? ", pending submission" : ""}`}
        disabled={busy}
        onClick={() => {
          setDraft((previous) => ({ ...previous, [key]: !available }));
          setNotice(null);
        }}
      >
        {content(available ? "Open" : "Off")}
      </button>
    );
  }

  return (
    <article className="space-y-4">
      <header className="overflow-hidden rounded-2xl bg-teal-950 px-4 py-4 text-white shadow-sm sm:px-6">
        <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-teal-100">
          <CalendarDays aria-hidden="true" className="size-4" /> Drapeworks installer portal
        </p>
        <h1 className="text-2xl font-semibold tracking-tight">{view.name}</h1>
      </header>

      <section className="space-y-3 rounded-2xl border border-slate-200 bg-white px-1 py-3 shadow-sm sm:px-4" aria-label="Crew schedule">
        <div className="space-y-3 px-2 sm:px-0">
          <div className="flex flex-wrap gap-2" role="group" aria-label="Schedule view">
            <Button variant="outline" aria-pressed={panel === "availability"} className="min-h-11 px-3 aria-pressed:border-teal-600 aria-pressed:bg-teal-50 aria-pressed:text-teal-900" onClick={() => setPanel("availability")}>Availability</Button>
            <Button variant="outline" aria-pressed={panel === "jobs"} className="min-h-11 px-3 aria-pressed:border-teal-600 aria-pressed:bg-teal-50 aria-pressed:text-teal-900" onClick={() => setPanel("jobs")}>Upcoming jobs</Button>
          </div>

          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon-lg" className="size-11" aria-label="Previous month" disabled={busy || currentIndex <= 0} onClick={() => changeMonth(months[currentIndex - 1])}>
              <ChevronLeft aria-hidden="true" />
            </Button>
            <select
              aria-label="Schedule month"
              value={view.month}
              onChange={(event) => changeMonth(event.target.value)}
              disabled={busy}
              className="min-h-11 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 text-sm font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-teal-600"
            >
              {months.map((month) => <option key={month} value={month}>{monthLabel.format(calendarDate(month + "-01"))}</option>)}
            </select>
            <Button variant="outline" size="icon-lg" className="size-11" aria-label="Next month" disabled={busy || currentIndex === months.length - 1} onClick={() => changeMonth(months[currentIndex + 1])}>
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>

          {panel === "availability" && (
            <p className="text-sm text-slate-600">
              Amber sessions are awaiting submission. Tap a session to change it. Saturdays are for crew planning.
            </p>
          )}
        </div>

        {panel === "availability" ? (
          <>
            <div className="grid grid-cols-6 text-center text-xs font-semibold text-slate-600">
              {weekdays.map((day) => <span key={day}>{day}</span>)}
            </div>
            <div className="space-y-2">
              {weeks.map((week) => (
                <div key={week[0]} className="grid grid-cols-6 border-t border-slate-200 pt-2 sm:gap-2">
                  {week.map((date) => date.startsWith(view.month) ? (
                    <div key={date} className="min-w-0 space-y-1 px-px sm:px-0">
                      <time
                        dateTime={date}
                        aria-current={date === view.today ? "date" : undefined}
                        className="block text-center text-sm font-semibold tabular-nums text-slate-800 aria-[current=date]:text-teal-700"
                      >
                        {Number(date.slice(-2))}
                      </time>
                      {sessions.map((session) => renderSlot(date, session))}
                    </div>
                  ) : <div key={date} aria-hidden="true" />)}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-2 pt-3 sm:px-0">
              <div className="space-y-1">
                {changed > 0 && <p className="text-sm font-semibold text-amber-900">{changed} pending {changed === 1 ? "change" : "changes"}</p>}
                <p className="text-sm text-slate-600">
                  {unsubmitted > 0 ? `${unsubmitted} open or off ${unsubmitted === 1 ? "session" : "sessions"} awaiting submission` : "Editable sessions are published."}
                </p>
              </div>
              <Button className={tealButton} disabled={busy || (!changed && !unsubmitted)} onClick={publish}>
                {busy ? "Working…" : "Submit"}
              </Button>
              {notice && <p role={notice.error ? "alert" : "status"} className={`w-full text-sm ${notice.error ? "text-red-700" : "text-teal-800"}`}>{notice.message}</p>}
            </div>
          </>
        ) : (
          <div className="space-y-2 px-2 sm:px-0">
            {view.jobs.filter((job) => job.date >= view.today).map((job) => (
              <Button
                key={job.orderId}
                variant="outline"
                className="h-auto min-h-11 w-full justify-between gap-3 whitespace-normal px-3 py-2 text-left"
                onClick={() => setDetail({ date: job.date, session: job.session })}
              >
                <span>{job.reference} · {job.summary}</span>
                <span className="shrink-0 text-xs text-slate-600">{displayDate(job.date)} · {job.session.toUpperCase()}</span>
              </Button>
            ))}
            {!view.jobs.some((job) => job.date >= view.today) && (
              <p className="rounded-lg bg-slate-50 px-3 py-4 text-sm text-slate-600">No upcoming jobs this month.</p>
            )}
          </div>
        )}
      </section>

      <Dialog open={activeJobs.length > 0} onOpenChange={(open) => { if (!open) setDetail(null); }}>
        {detail && activeJobs.length > 0 && (
          <DialogContent showCloseButton={false} className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-lg font-semibold">Booked installation{activeJobs.length > 1 ? "s" : ""}</DialogTitle>
              <DialogDescription>{displayDate(detail.date)} · {periods[detail.session]} session</DialogDescription>
            </DialogHeader>
            {activeJobs.map((job) => (
              <div key={job.orderId} className="space-y-2 rounded-xl border border-slate-200 p-3">
                <p className="font-semibold text-slate-900">{job.reference}</p>
                <p className="text-slate-700">{job.summary} · {job.durationMinutes ?? job.minutes} min</p>
                <p className="text-slate-700">
                  {job.time ? `Scheduled at ${appointmentClockTime(job.time)}` : `Arrival ${arrivalWindow(job.session)}`}
                </p>
                <p className="break-words text-slate-700">{job.address}</p>
                <Link href={`/install/${job.installerToken}`} className="inline-flex min-h-11 items-center font-semibold text-teal-800 underline underline-offset-4">
                  View installation details
                </Link>
              </div>
            ))}
            <DialogClose render={<Button variant="outline" className="min-h-11" />}>Back to schedule</DialogClose>
          </DialogContent>
        )}
      </Dialog>

      <Dialog open={nextMonth !== null} onOpenChange={(open) => { if (!open) setNextMonth(null); }}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-lg font-semibold">
              <LockKeyhole aria-hidden="true" className="size-4 text-amber-800" /> Discard pending changes?
            </DialogTitle>
            <DialogDescription>Switching months will discard changes you haven’t submitted.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap justify-end gap-2">
            <DialogClose render={<Button variant="outline" className="min-h-11" />}>Stay here</DialogClose>
            <Button className={tealButton} onClick={() => { if (nextMonth) navigateMonth(nextMonth); }}>Discard and switch</Button>
          </div>
        </DialogContent>
      </Dialog>
    </article>
  );
}
