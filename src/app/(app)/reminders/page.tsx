import Link from "next/link";

import { EmptyState } from "@/components/ui/empty-state";
import { ReminderReadToggle } from "@/components/reminders/read-toggle";
import { RemindersQueueRefresh } from "@/components/reminders/queue-refresh";
import { requireSession } from "@/lib/auth/require-role";
import { loadReminders } from "@/lib/reminders/load";
import type {
  LoadedReminder,
  ReminderGroup,
  RemindersPayload,
} from "@/lib/reminders/engine";
import type { ReminderFunction } from "@/lib/reminders/rules";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reminders — Drapeworks CRM" };

const GROUPS: { key: ReminderGroup; label: string }[] = [
  { key: "overdue", label: "Overdue" },
  { key: "today", label: "Today" },
  { key: "upcoming", label: "Upcoming" },
];

function tabClass(selected: boolean) {
  return `whitespace-nowrap rounded-lg px-2 py-2 text-xs font-medium transition-colors sm:px-4 sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${
    selected
      ? "bg-slate-900 text-white shadow-sm"
      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
  }`;
}

function StatusCell({ r }: { r: LoadedReminder }) {
  if (!r.isDue) {
    return <span className="text-xs text-slate-400">Not due yet</span>;
  }
  return (
    <span className="flex items-center gap-2">
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${
          r.read ? "bg-slate-300" : "bg-teal-500"
        }`}
        aria-hidden
      />
      <span className="text-xs text-slate-600">
        {r.read ? "Read" : "Unread"}
      </span>
      <ReminderReadToggle reminderKey={r.key} read={r.read} />
    </span>
  );
}

function ReminderCard({ r }: { r: LoadedReminder }) {
  return (
    <div className="min-w-0 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            {r.isDue && !r.read && (
              <span
                className="h-2 w-2 shrink-0 rounded-full bg-teal-500"
                aria-hidden
              />
            )}
            <p className="min-w-0 truncate text-sm font-semibold text-slate-900">
              {r.action}
            </p>
          </div>
          <p className="mt-0.5 truncate text-xs text-slate-500">
            {r.customerName} · {r.reference}
          </p>
        </div>
        {r.ruleLabel !== r.action && (
          <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
            {r.ruleLabel}
          </span>
        )}
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <span className="text-xs text-slate-500">
          Due <span className="font-medium text-slate-700">{r.initialDue}</span>
        </span>
        <Link
          href={r.href}
          className="inline-flex min-h-11 items-center text-xs font-medium text-teal-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 sm:min-h-0"
        >
          Open
        </Link>
      </div>
      {r.isDue && (
        <div className="mt-2 border-t border-slate-100 pt-2">
          <StatusCell r={r} />
        </div>
      )}
    </div>
  );
}

function ReminderGroupSection({
  label,
  rows,
}: {
  label: string;
  rows: LoadedReminder[];
}) {
  if (rows.length === 0) return null;
  return (
    <section className="mb-6">
      <h2 className="mb-3 text-sm font-semibold text-slate-600">
        {label} <span className="font-normal text-slate-400">({rows.length})</span>
      </h2>
      <div className="grid gap-3 md:grid-cols-2 xl:hidden">
        {rows.map((r) => (
          <ReminderCard key={r.key} r={r} />
        ))}
      </div>
      <div className="hidden overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm xl:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b bg-slate-50/70 text-left text-slate-600">
              {["Reminder", "Customer", "Reference", "Due", "Status", ""].map(
                (h) => (
                  <th key={h} className="px-4 py-3 text-xs font-medium">
                    {h}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b last:border-0">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    {r.isDue && !r.read && (
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-teal-500"
                        aria-hidden
                      />
                    )}
                    <span className="font-medium text-slate-900">
                      {r.action}
                    </span>
                  </div>
                  {r.ruleLabel !== r.action && (
                    <div className="mt-0.5 text-xs text-slate-500">
                      {r.ruleLabel}
                    </div>
                  )}
                </td>
                <td className="px-4 py-3 text-slate-700">{r.customerName}</td>
                <td className="px-4 py-3 text-slate-700">{r.reference}</td>
                <td className="px-4 py-3 whitespace-nowrap text-slate-700">
                  {r.initialDue}
                </td>
                <td className="px-4 py-3">
                  <StatusCell r={r} />
                </td>
                <td className="px-4 py-3 text-right">
                  <Link
                    href={r.href}
                    className="text-xs font-medium text-teal-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                  >
                    Open
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default async function RemindersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const session = await requireSession();
  const p = await searchParams;

  let data: RemindersPayload | null = null;
  try {
    data = await loadReminders({
      userId: session.user.id,
      role: session.profile.role,
    });
  } catch {
    data = null;
  }

  const canSeePreSales = session.profile.role !== "ops";
  const requestedFn = p.fn === "postsales" ? "postsales" : "presales";
  const fn: ReminderFunction = canSeePreSales ? requestedFn : "postsales";
  const isAdmin = session.profile.role === "admin";

  const tabs = (
    <nav
      aria-label="Reminder functions"
      className="inline-flex min-w-0 overflow-x-auto rounded-xl border border-slate-200 bg-white p-1 shadow-sm"
    >
      {canSeePreSales && (
        <Link
          aria-current={fn === "presales" ? "page" : undefined}
          href="/reminders?fn=presales"
          className={tabClass(fn === "presales")}
        >
          Pre-sales
        </Link>
      )}
      <Link
        aria-current={fn === "postsales" ? "page" : undefined}
        href="/reminders?fn=postsales"
        className={tabClass(fn === "postsales")}
      >
        Post-sales
      </Link>
    </nav>
  );

  const toolbar = (
    <div className="mb-6 flex items-center justify-between gap-2 max-[360px]:flex-col max-[360px]:items-stretch sm:gap-3">
      {tabs}
      {isAdmin && (
        <Link
          href="/admin/reminders"
          className="inline-flex h-10 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 sm:px-4"
        >
          Configure reminders
        </Link>
      )}
    </div>
  );

  return (
    <main className="mx-auto max-w-[1536px] px-4 py-6 sm:px-6 sm:py-8">
      <RemindersQueueRefresh />
      <div className="mb-4">
        <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">
          Reminders
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {fn === "presales"
            ? "Leads with a scheduled next action date. Undated Reply Required and Send Quotation work stays in the Leads queue."
            : "Orders waiting at a fulfilment stage."}
        </p>
      </div>
      {toolbar}
      {data === null ? (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-8 text-center">
          <p className="font-medium text-red-800">
            Reminders could not be loaded
          </p>
          <p className="mt-1 text-sm text-red-700">
            This may be a temporary problem — nothing was changed.
          </p>
          <Link
            href={`/reminders?fn=${fn}`}
            className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
          >
            Retry
          </Link>
        </div>
      ) : (
        <>
          {data.occurrences.filter((o) => o.fn === fn).length === 0 && (
            <EmptyState
              title="No reminders"
              description={
                fn === "presales"
                  ? "No active leads have a scheduled next action right now."
                  : "No orders are waiting at a watched stage right now."
              }
            />
          )}
          {GROUPS.map((g) => (
            <ReminderGroupSection
              key={g.key}
              label={g.label}
              rows={data.occurrences.filter(
                (o) => o.fn === fn && o.group === g.key,
              )}
            />
          ))}
        </>
      )}
    </main>
  );
}
