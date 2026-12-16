import { AlertTriangle, CalendarDays, UserRound } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { arrivalWindow } from "@/lib/scheduling/appointment-label";
import { STATUS_COLOURS, STATUS_LABELS } from "@/lib/status-flow";
import { cn } from "@/lib/utils";

export type SchedulingSlot = {
  date: string;
  session: "am" | "pm";
};

export type SchedulingJob = SchedulingSlot & {
  minutes: number;
  durationMinutes?: number;
  time?: string;
  orderId: string;
  summary: string;
  address: string;
  installerToken: string;
  reference: string;
};

export type DeskTask = {
  id: string;
  kind: string;
  owner: string;
  note: string;
  createdAt: string;
};

const SG_DATE = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Singapore",
  day: "2-digit",
  month: "short",
  year: "numeric",
});

const SG_WEEKDAY = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Singapore",
  weekday: "short",
});

const SG_DATETIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Singapore",
  day: "2-digit",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

export function formatSgDate(date: string): string {
  return SG_DATE.format(new Date(`${date}T00:00:00Z`));
}

export function formatSgWeekday(date: string): string {
  return SG_WEEKDAY.format(new Date(`${date}T00:00:00Z`));
}

export function formatSgDateTime(value: string): string {
  return SG_DATETIME.format(new Date(value));
}

export function sessionName(session: "am" | "pm"): string {
  return session === "am" ? "AM" : "PM";
}

export function slotKey(slot: SchedulingSlot): string {
  return `${slot.date}:${slot.session}`;
}

export function distinctSlotDates(slots: SchedulingSlot[]): number {
  return new Set(slots.map((slot) => slot.date)).size;
}

export function statusLabel(status: string): string {
  const labels: Record<string, string> = STATUS_LABELS;
  return labels[status] ?? status.replaceAll("_", " ");
}

export function statusClasses(status: string): string {
  const colours: Record<string, string> = STATUS_COLOURS;
  return colours[status] ?? "bg-slate-100 text-slate-700";
}

export function taskKindLabel(kind: string): string {
  switch (kind) {
    case "shortage":
      return "Date shortage";
    case "preferences":
      return "Customer preferences";
    case "reschedule":
      return "Reschedule follow-up";
    case "hanging":
      return "Jason hanging";
    default:
      return kind.replaceAll("_", " ");
  }
}

export function ownerLabel(owner: string): string {
  return owner === "jason" ? "Jason" : "Ops";
}

export function FeatureUnavailable() {
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" aria-hidden="true" />
        <div>
          <h2 className="text-base font-semibold text-slate-900">Installation scheduling is unavailable</h2>
          <p className="mt-1 text-sm text-slate-600">
            The scheduling database migration has not been applied yet. Existing order fulfilment tools continue to work.
          </p>
        </div>
      </div>
    </section>
  );
}

export function WarningCallout({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div>
          <p className="font-semibold">{title}</p>
          <div className="mt-1 space-y-1 text-amber-800">{children}</div>
        </div>
      </div>
    </div>
  );
}

export function EligibleDates({ slots }: { slots: SchedulingSlot[] }) {
  const byDate = new Map<string, Array<"am" | "pm">>();
  for (const slot of slots) {
    const sessions = byDate.get(slot.date) ?? [];
    sessions.push(slot.session);
    byDate.set(slot.date, sessions);
  }
  const dates = [...byDate.keys()].sort();

  if (dates.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-4 text-sm text-slate-600">
        No eligible installation dates are currently open.
      </div>
    );
  }

  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {dates.map((date) => {
        const sessions = byDate.get(date) ?? [];
        return (
          <article key={date} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="text-sm font-semibold text-slate-900">
                <time dateTime={date}>{formatSgDate(date)}</time>
              </h4>
              <span className="text-xs text-slate-500">{formatSgWeekday(date)}</span>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              {(["am", "pm"] as const).map((session) => {
                const eligible = sessions.includes(session);
                return (
                  <div
                    key={session}
                    className={cn(
                      "rounded-md border px-2 py-2 text-center text-xs font-medium",
                      eligible
                        ? "border-teal-200 bg-teal-50 text-teal-800"
                        : "border-slate-200 bg-white text-slate-400",
                    )}
                  >
                    <span className="block">{sessionName(session)}</span>
                    <span className="mt-0.5 block font-normal">{eligible ? arrivalWindow(session) : "Not open"}</span>
                  </div>
                );
              })}
            </div>
          </article>
        );
      })}
    </div>
  );
}

export function TaskList({
  tasks,
  resolveButton,
}: {
  tasks: DeskTask[];
  resolveButton?: (task: DeskTask) => React.ReactNode;
}) {
  if (tasks.length === 0) {
    return <p className="text-sm text-slate-500">No open installation follow-ups.</p>;
  }

  return (
    <div className="space-y-3">
      {tasks.map((task) => {
        const pending = task.kind === "reschedule" || task.kind === "preferences";
        return (
          <article
            key={task.id}
            className={cn(
              "rounded-lg border p-3",
              pending ? "border-amber-200 bg-amber-50" : "border-slate-200 bg-slate-50",
            )}
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge className={pending ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-700"}>
                    {taskKindLabel(task.kind)}
                  </Badge>
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-600">
                    <UserRound className="h-3.5 w-3.5" aria-hidden="true" />
                    Assigned to {ownerLabel(task.owner)}
                  </span>
                </div>
                {task.note ? <p className="mt-2 whitespace-pre-wrap break-words text-sm text-slate-800">{task.note}</p> : null}
                <p className="mt-1 text-xs text-slate-500">
                  Opened {formatSgDateTime(task.createdAt)}
                  {task.kind === "reschedule" ? " · customer follow-up needed" : ""}
                </p>
              </div>
              {resolveButton ? <div className="shrink-0">{resolveButton(task)}</div> : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}

export type MonthCell = {
  date: string;
  inMonth: boolean;
  day: number;
};

function utcDate(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, days: number): Date {
  const copy = new Date(date.getTime());
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

export function monthWeeks(month: string): MonthCell[][] {
  const first = utcDate(`${month}-01`);
  const firstDay = first.getUTCDay();
  const mondayOffset = firstDay === 0 ? -6 : 1 - firstDay;
  const firstMonday = addUtcDays(first, mondayOffset);
  const nextMonth = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1));
  const weeks: MonthCell[][] = [];

  for (let weekStart = firstMonday; weekStart < nextMonth; weekStart = addUtcDays(weekStart, 7)) {
    const week: MonthCell[] = [];
    for (let index = 0; index < 6; index += 1) {
      const date = addUtcDays(weekStart, index);
      const iso = isoDate(date);
      week.push({
        date: iso,
        inMonth: iso.startsWith(month),
        day: date.getUTCDate(),
      });
    }
    weeks.push(week);
  }
  return weeks;
}

export function monthName(month: string): string {
  return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" }).format(utcDate(`${month}-01`));
}

export function shiftMonth(month: string, amount: number): string {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber - 1 + amount, 1)).toISOString().slice(0, 7);
}

export function SectionHeader({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          {icon ?? <CalendarDays className="h-5 w-5 text-teal-600" aria-hidden="true" />}
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
        </div>
        {description ? <p className="mt-1 text-sm text-slate-600">{description}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
