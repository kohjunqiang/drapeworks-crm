import { CalendarDays, ChevronLeft, ChevronRight, ExternalLink, KeyRound, UsersRound } from "lucide-react";
import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { appointmentClockTime, arrivalWindow } from "@/lib/scheduling/appointment-label";
import { ready } from "@/lib/scheduling/capacity";
import { getDeskCrew } from "@/lib/scheduling/desk";
import { cn } from "@/lib/utils";

import { CrewLinkActions, CrewPinsForm } from "../crew-actions";
import {
  FeatureUnavailable,
  formatSgDate,
  formatSgWeekday,
  monthName,
  monthWeeks,
  SectionHeader,
  sessionName,
  shiftMonth,
  slotKey,
  type SchedulingJob,
} from "../shared";

export const dynamic = "force-dynamic";
export const metadata = { title: "Crew availability — Drapeworks CRM" };

type SearchParams = { month?: string | string[] };

function JobDetails({ job }: { job: SchedulingJob }) {
  return (
    <div className="mt-2 space-y-2 border-t border-teal-200 pt-2 text-xs text-slate-700">
      <p className="font-medium text-slate-900">{job.reference}</p>
      <p className="break-words">{job.summary}</p>
      <p>{job.time ? `Scheduled at ${appointmentClockTime(job.time)}` : `Arrival ${arrivalWindow(job.session)}`} · {job.durationMinutes ?? job.minutes} minutes</p>
      <p className="break-words">{job.address}</p>
      <Link
        href={`/install/${job.installerToken}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-teal-300 bg-white px-3 font-medium text-teal-700 hover:bg-teal-50"
      >
        Open installer job link
        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
      </Link>
    </div>
  );
}

function CrewSlot({
  session,
  available,
  blocked,
  past,
  jobs,
}: {
  session: "am" | "pm";
  available: boolean | undefined;
  blocked: boolean;
  past: boolean;
  jobs: SchedulingJob[];
}) {
  const state = jobs.length
    ? "booked"
    : blocked
      ? "locked"
      : available === undefined
        ? past ? "past" : "unsubmitted"
        : available
          ? "open"
          : "closed";

  const classes = cn(
    "min-h-11 min-w-0 rounded-lg border px-2 py-2 text-left text-xs",
    state === "booked" && "border-teal-300 bg-teal-100 text-teal-950",
    state === "open" && "border-teal-200 bg-teal-50 text-teal-900",
    state === "closed" && "border-slate-200 bg-slate-100 text-slate-500",
    state === "locked" && "border-dashed border-slate-300 bg-white text-slate-500",
    state === "past" && "border-slate-200 bg-slate-50 text-slate-600",
    state === "unsubmitted" && "border-amber-300 bg-amber-50 text-amber-900",
  );

  const label = state === "booked"
    ? jobs.length > 1 ? `${jobs.length} booked` : "Booked"
    : state === "locked"
      ? "Locked"
      : state === "past"
        ? "Past"
      : state === "unsubmitted"
        ? "Not submitted"
        : state === "open"
          ? "Open"
          : "Unavailable";

  const content = (
    <>
      <span className="flex flex-wrap items-center justify-between gap-x-1 font-semibold">
        <span>{jobs.length > 0 ? sessionName(session) : session === "am" ? "Morning" : "Afternoon"}</span>
        <span className="text-[11px] font-medium">{label}</span>
      </span>
      {jobs.length === 1 && (
        <span className="mt-1 block text-[11px]">
          {jobs[0]?.time ? appointmentClockTime(jobs[0].time) : arrivalWindow(session)}
        </span>
      )}
    </>
  );

  if (jobs.length === 0) {
    return <div className={classes}>{content}</div>;
  }

  return (
    <details className={cn(classes, "group")}>
      <summary className="min-h-11 cursor-pointer list-none rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
        {content}
        <span className="mt-1 block text-[11px] font-medium text-teal-700">Tap for job details</span>
      </summary>
      {jobs.map((job) => <JobDetails key={job.orderId} job={job} />)}
    </details>
  );
}

export default async function InstallationsCrewPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await requireRole(["admin", "ops"]);
  const { month: requestedMonth } = await searchParams;
  const currentMonth = todayInSingapore().slice(0, 7);
  const monthOptions = Array.from({ length: 15 }, (_, index) => shiftMonth(currentMonth, index - 2));
  const month = typeof requestedMonth === "string" && monthOptions.includes(requestedMonth) ? requestedMonth : currentMonth;
  const monthIndex = monthOptions.indexOf(month);

  if (!(await ready(db))) {
    return (
      <main className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
        <FeatureUnavailable />
      </main>
    );
  }

  const crew = await getDeskCrew(month);
  const shifts = new Map(crew.shifts.map((shift) => [slotKey(shift), shift.available]));
  const jobs = new Map<string, SchedulingJob[]>();
  for (const job of crew.jobs) {
    const key = slotKey(job);
    const slotJobs = jobs.get(key) ?? [];
    slotJobs.push(job);
    jobs.set(key, slotJobs);
  }
  const blocked = new Set(crew.blocked.map((slot) => slotKey(slot)));
  const weeks = monthWeeks(month).filter((week) => week.some((cell) => cell.inMonth));
  const editableKeys = weeks.flat()
    .filter((cell) => cell.inMonth && cell.date >= crew.today)
    .flatMap((cell) => [`${cell.date}:am`, `${cell.date}:pm`])
    .filter((key) => !jobs.has(key) && !blocked.has(key));
  const submittedSessions = editableKeys.filter((key) => shifts.has(key)).length;
  const submissionState = editableKeys.length === 0
    ? "No editable sessions"
    : submittedSessions === 0
      ? "Unsubmitted"
      : submittedSessions < editableKeys.length
        ? "Partially published"
        : "Published";

  return (
    <main className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-5 flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">Crew availability</h1>
          <p className="mt-1 text-sm text-slate-600">
            Published crew availability, booked installation detail, and portal access for {monthName(month)}.
          </p>
        </div>
        <form method="get" className="grid grid-cols-[2.75rem_minmax(0,1fr)_2.75rem_auto] items-end gap-1 rounded-lg border border-slate-200 bg-white p-2 sm:gap-2 sm:p-3">
          {monthIndex > 0 ? (
            <Link href={`/installations/crew?month=${monthOptions[monthIndex - 1]}`} aria-label="Previous month" className="grid min-h-11 place-items-center rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50">
              <ChevronLeft className="size-4" aria-hidden="true" />
            </Link>
          ) : <span className="grid min-h-11 place-items-center rounded-lg bg-slate-100 text-slate-400"><ChevronLeft className="size-4" aria-hidden="true" /></span>}
          <label className="grid min-w-0 gap-1 text-sm font-medium text-slate-800">
            <span className="sr-only">Month</span>
            <select
              name="month"
              defaultValue={month}
              className="min-h-11 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-1.5 text-sm text-slate-800 focus-visible:outline-2 focus-visible:outline-teal-600 sm:px-3"
            >
              {monthOptions.map((option) => (
                <option key={option} value={option}>{monthName(option)}</option>
              ))}
            </select>
          </label>
          {monthIndex < monthOptions.length - 1 ? (
            <Link href={`/installations/crew?month=${monthOptions[monthIndex + 1]}`} aria-label="Next month" className="grid min-h-11 place-items-center rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50">
              <ChevronRight className="size-4" aria-hidden="true" />
            </Link>
          ) : <span className="grid min-h-11 place-items-center rounded-lg bg-slate-100 text-slate-400"><ChevronRight className="size-4" aria-hidden="true" /></span>}
          <Button type="submit" className="min-h-11 bg-teal-700 hover:bg-teal-800">View</Button>
        </form>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(300px,0.4fr)_minmax(0,0.6fr)]">
        <aside className="order-2 space-y-4 lg:order-1">
          <section className="rounded-lg border-t-4 border-teal-600 bg-white p-4 shadow-none sm:p-6">
            <SectionHeader
              icon={<UsersRound className="h-5 w-5 text-teal-600" aria-hidden="true" />}
              title={crew.name}
              description={`${monthName(month)} · Today ${formatSgDate(crew.today)}`}
              action={
                <Badge className={submissionState === "Published" ? "bg-teal-100 text-teal-800" : "bg-amber-100 text-amber-800"}>
                  {submissionState}
                </Badge>
              }
            />
            <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-slate-50 p-3 text-sm">
              <div>
                <dt className="text-xs text-slate-500">Editable sessions published</dt>
                <dd className="mt-1 font-semibold text-slate-900">{submittedSessions} / {editableKeys.length}</dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Booked jobs</dt>
                <dd className="mt-1 font-semibold text-slate-900">{crew.jobs.length}</dd>
              </div>
            </dl>
            <div className="mt-4 border-t border-slate-100 pt-4">
              <h3 className="mb-2 text-sm font-semibold text-slate-900">Crew portal link</h3>
              <CrewLinkActions url={crew.url} pinsConfigured={crew.pinsConfigured} />
            </div>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-slate-900">Access PINs</h2>
              <Badge className={crew.pinsConfigured ? "bg-teal-100 text-teal-800" : "bg-amber-100 text-amber-800"}>
                {crew.pinsConfigured ? "Configured" : "Not configured"}
              </Badge>
            </div>
            {session.profile.role === "admin" ? (
              <CrewPinsForm pinsConfigured={crew.pinsConfigured} />
            ) : (
              <div className="flex items-start gap-2 rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
                <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
                <p>PINs can only be changed by an admin. They are never displayed after being set.</p>
              </div>
            )}
          </section>
        </aside>

        <section className="order-1 rounded-lg border border-slate-200 bg-white p-3 sm:p-5 lg:order-2">
          <SectionHeader
            icon={<CalendarDays className="h-5 w-5 text-teal-600" aria-hidden="true" />}
            title={`${monthName(month)} calendar`}
            description="Monday to Saturday. Amber sessions have no published submission; booked sessions expand for job detail."
          />
          <div className="mt-4 space-y-4">
            {weeks.map((week) => (
              <details key={week[0]?.date} open className="rounded-lg border border-slate-200">
                <summary className="min-h-11 cursor-pointer rounded-lg bg-slate-50 px-3 py-3 text-sm font-semibold text-slate-800 focus-visible:outline-2 focus-visible:outline-teal-600">
                  Week of {formatSgDate(week.find((cell) => cell.inMonth)?.date ?? `${month}-01`)}
                </summary>
                <div className="grid grid-cols-1 gap-2 border-t border-slate-200 p-2 sm:grid-cols-2 2xl:grid-cols-3">
                  {week.filter((cell) => cell.inMonth).map((cell) => (
                    <article
                      key={cell.date}
                      className="min-w-0 rounded-lg border border-slate-200 bg-white p-2"
                    >
                      <div className="mb-2 flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">{formatSgWeekday(cell.date)} {cell.day}</h3>
                      </div>
                      <div className="grid grid-cols-2 items-start gap-1.5">
                        {(["am", "pm"] as const).map((slotSession) => {
                          const key = `${cell.date}:${slotSession}`;
                          return (
                            <CrewSlot
                              key={key}
                              session={slotSession}
                              available={shifts.get(key)}
                              blocked={blocked.has(key)}
                              past={cell.date < crew.today}
                              jobs={jobs.get(key) ?? []}
                            />
                          );
                        })}
                      </div>
                    </article>
                  ))}
                </div>
              </details>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}
