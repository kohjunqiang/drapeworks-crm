import { ArrowRight, ClipboardList } from "lucide-react";
import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { readRules, ready } from "@/lib/scheduling/capacity";
import { getDesk } from "@/lib/scheduling/desk";
import { cn } from "@/lib/utils";

import { ResolveTaskButton } from "./installation-actions";
import {
  FeatureUnavailable,
  formatSgDateTime,
  ownerLabel,
  statusClasses,
  statusLabel,
  taskKindLabel,
  type DeskTask,
} from "./shared";

export const dynamic = "force-dynamic";
export const metadata = { title: "Installations — Drapeworks CRM" };

type DeskRow = Awaited<ReturnType<typeof getDesk>>["rows"][number];

function isShortage(row: DeskRow, minimumDates: number): boolean {
  return row.tasks.some((task) => task.kind === "shortage") ||
    (row.linked && row.count !== null && row.count < minimumDates);
}

function invitationText(row: DeskRow): string {
  if (!row.linked) return "No link";
  if (row.count === null) return "Link active";
  if (row.count === 0) return "No dates left";
  if (row.count === 1) return "1 date left";
  return `${row.count} dates open`;
}

function TaskSummary({ tasks }: { tasks: DeskTask[] }) {
  if (tasks.length === 0) return <span className="text-sm text-slate-400">None</span>;
  return (
    <div className="space-y-2">
      {tasks.map((task) => (
        <div key={task.id} className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge className={task.kind === "reschedule" || task.kind === "preferences" ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-700"}>
                {taskKindLabel(task.kind)}
              </Badge>
              <span className="text-xs text-slate-500">{ownerLabel(task.owner)}</span>
            </div>
            {task.note ? <p className="mt-1 line-clamp-2 break-words text-xs text-slate-600">{task.note}</p> : null}
            <p className="mt-0.5 text-xs text-slate-400">Opened {formatSgDateTime(task.createdAt)}</p>
          </div>
          <ResolveTaskButton taskId={task.id} />
        </div>
      ))}
    </div>
  );
}

function RowBadges({ row, minimumDates }: { row: DeskRow; minimumDates: number }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge className={cn("border-transparent", statusClasses(row.status))}>{statusLabel(row.status)}</Badge>
      {row.route === "jason" ? <Badge className="bg-purple-100 text-purple-800">Jason</Badge> : null}
      {row.route === "none" ? <Badge className="bg-slate-100 text-slate-600">No installation</Badge> : null}
      {isShortage(row, minimumDates) ? <Badge className="bg-amber-100 text-amber-800">Shortage</Badge> : null}
    </div>
  );
}

export default async function InstallationsPage() {
  await requireRole(["admin", "ops"]);

  if (!(await ready(db))) {
    return (
      <main className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
        <header className="mb-6">
          <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">Installations</h1>
          <p className="mt-1 text-sm text-slate-600">Schedule follow-ups, customer invitations, and crew work.</p>
        </header>
        <FeatureUnavailable />
      </main>
    );
  }

  const [desk, { minimumDates }] = await Promise.all([getDesk(), readRules(db)]);
  const rows = desk.rows;
  const statusCounts = new Map<string, number>();
  const taskCounts = new Map<string, number>();
  for (const row of rows) {
    statusCounts.set(row.status, (statusCounts.get(row.status) ?? 0) + 1);
    for (const task of row.tasks) {
      taskCounts.set(task.kind, (taskCounts.get(task.kind) ?? 0) + 1);
    }
  }

  return (
    <main className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">Installations</h1>
          <p className="mt-1 text-sm text-slate-600">
            Actionable booking shortages and durable follow-ups. Tasks stay assigned until explicitly resolved.
          </p>
        </div>
        <Link
          href="/installations/crew"
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600"
        >
          Crew availability
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </header>

      <section aria-label="Installation status counts" className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs text-slate-500">Queue</p>
          <p className="mt-1 text-2xl font-semibold text-slate-900">{rows.length}</p>
        </div>
        {[...statusCounts.entries()].map(([status, count]) => (
          <div key={status} className="rounded-lg border border-slate-200 bg-white p-3">
            <Badge className={cn("border-transparent", statusClasses(status))}>{statusLabel(status)}</Badge>
            <p className="mt-2 text-2xl font-semibold text-slate-900">{count}</p>
          </div>
        ))}
      </section>

      {taskCounts.size > 0 ? (
        <section aria-label="Open follow-up counts" className="mb-4 flex flex-wrap gap-2">
          {[...taskCounts.entries()].map(([kind, count]) => (
            <span key={kind} className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-900">
              {taskKindLabel(kind)} · {count}
            </span>
          ))}
        </section>
      ) : null}

      {rows.length === 0 ? (
        <EmptyState
          title="No installation work is waiting"
          description="Orders that need scheduling, shortage follow-up, or have active customer links will appear here."
        />
      ) : (
        <>
          <div className="hidden overflow-hidden rounded-lg border border-slate-200 bg-white md:block">
            <table className="w-full text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium">Order</th>
                  <th scope="col" className="px-4 py-3 font-medium">Status</th>
                  <th scope="col" className="px-4 py-3 font-medium">Invitation</th>
                  <th scope="col" className="px-4 py-3 font-medium">Assigned follow-ups</th>
                  <th scope="col" className="px-4 py-3 font-medium text-right">Open</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.orderId} className="align-top">
                    <td className="px-4 py-4">
                      <Link href={`/installations/${row.orderId}`} className="font-semibold text-teal-700 underline-offset-4 hover:underline">
                        {row.reference}
                      </Link>
                      <p className="mt-1 break-words text-sm text-slate-700">{row.customer}</p>
                    </td>
                    <td className="px-4 py-4"><RowBadges row={row} minimumDates={minimumDates} /></td>
                    <td className="px-4 py-4">
                      <span className={cn("font-medium", isShortage(row, minimumDates) ? "text-amber-800" : "text-slate-700")}>{invitationText(row)}</span>
                      {isShortage(row, minimumDates) ? <p className="mt-1 text-xs text-amber-700">Review crew capacity or arrange manually.</p> : null}
                    </td>
                    <td className="min-w-72 px-4 py-4"><TaskSummary tasks={row.tasks} /></td>
                    <td className="px-4 py-4 text-right">
                      <Link
                        href={`/installations/${row.orderId}`}
                        className="inline-flex min-h-11 items-center rounded-lg border border-slate-300 px-3 text-sm font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Details
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="space-y-3 md:hidden">
            {rows.map((row) => (
              <article key={row.orderId} className="rounded-lg border border-slate-200 bg-white p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <Link href={`/installations/${row.orderId}`} className="text-base font-semibold text-teal-700 underline-offset-4 hover:underline">
                      {row.reference}
                    </Link>
                    <p className="mt-1 break-words text-sm text-slate-700">{row.customer}</p>
                  </div>
                  <ClipboardList className="h-5 w-5 shrink-0 text-teal-600" aria-hidden="true" />
                </div>
                <div className="mt-3"><RowBadges row={row} minimumDates={minimumDates} /></div>
                <div className="mt-3 rounded-lg bg-slate-50 p-3">
                  <p className="text-xs text-slate-500">Invitation</p>
                  <p className={cn("mt-1 text-sm font-medium", isShortage(row, minimumDates) ? "text-amber-800" : "text-slate-800")}>{invitationText(row)}</p>
                </div>
                <div className="mt-3">
                  <TaskSummary tasks={row.tasks} />
                </div>
                <Link
                  href={`/installations/${row.orderId}`}
                  className="mt-4 flex min-h-11 items-center justify-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700"
                >
                  Open scheduling detail
                </Link>
              </article>
            ))}
          </div>
        </>
      )}
    </main>
  );
}
