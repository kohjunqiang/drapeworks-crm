"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, ChevronDown, RefreshCw } from "lucide-react";

import type {
  LoadedReminder,
  RemindersPayload,
} from "@/lib/reminders/engine";
import { REMINDERS_CHANGED_EVENT } from "@/lib/reminders/rules";
import type { ReminderWorkLoadedTask } from "@/lib/reminders/work-types";

import { ReminderReadToggle } from "./read-toggle";
import { WorkTaskReadToggle } from "./work-read-toggle";

type BellState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ok"; data: RemindersPayload };

const POLL_MS = 60_000;

function workTaskHref(task: ReminderWorkLoadedTask): string {
  const params = new URLSearchParams({
    view: "team",
    stage: "all",
    task: task.stateKey,
  });
  return `/reminders?${params.toString()}`;
}

function workStageLabel(task: ReminderWorkLoadedTask): string {
  if (task.stage === "pre_appointment") return "Pre-appointment";
  if (task.stage === "post_appointment") return "Post-appointment";
  return "Post-sales";
}

/**
 * The in-app notification bell. All reminders are derived server-side; this
 * only polls /api/reminders — on mount, on window focus, and on a modest
 * interval while the tab is visible. A failed fetch shows an explicit retry
 * state, never a silently-zero badge.
 */
export function ReminderBell() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<BellState>({ kind: "loading" });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/reminders", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as RemindersPayload;
      setState({ kind: "ok", data });
    } catch {
      setState({ kind: "error" });
    }
  }, []);

  useEffect(() => {
    const onFocus = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    // The initial fetch is scheduled rather than run in the effect body so
    // the resulting setState cannot trigger a cascading synchronous render.
    const initial = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    window.addEventListener("focus", onFocus);
    window.addEventListener(REMINDERS_CHANGED_EVENT, onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(REMINDERS_CHANGED_EVENT, onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  // Escape closes and focus returns to the trigger; outside clicks close.
  // On open, focus lands inside the panel.
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    panel
      ?.querySelector<HTMLElement>(
          "a[href], button:not([disabled])",
        )
      ?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointer = (e: MouseEvent) => {
      if (
        panel &&
        !panel.contains(e.target as Node) &&
        !triggerRef.current?.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
    };
  }, [open]);

  const unread =
    state.kind === "ok" ? state.data.unreadDueCount : null;

  const dueLegacy: LoadedReminder[] =
    state.kind === "ok"
      ? state.data.occurrences.filter((o) => o.isDue)
      : [];
  const work = state.kind === "ok" ? state.data.work : undefined;
  const dueWork =
    work?.tasks.filter(
      (task) =>
        task.completion.status === "open" &&
        task.isDue &&
        (task.alert.ownershipRelevantToViewer || task.alert.escalationRelevantToViewer),
    ) ?? [];
  const itemCount = dueLegacy.length + dueWork.length;
  const viewAllHref = work ? "/reminders?view=team&stage=all" : "/reminders";

  const remindersActive =
    pathname === "/reminders" || pathname.startsWith("/admin/reminders");

  return (
    <div className="relative flex items-center gap-1">
      <Link
        href="/reminders"
        aria-current={remindersActive ? "page" : undefined}
        className={
          remindersActive
            ? "hidden min-h-11 items-center gap-2 rounded bg-slate-100 px-3 text-sm font-medium text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 xl:flex"
            : "hidden min-h-11 items-center gap-2 rounded px-3 text-sm text-slate-600 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 xl:flex"
        }
      >
        <Bell className="h-5 w-5" />
        <span>Reminders</span>
        {unread !== null && unread > 0 && (
          <span
            aria-hidden
            className="flex h-5 min-w-5 items-center justify-center rounded-full bg-teal-600 px-1.5 text-xs font-semibold leading-none text-white"
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </Link>
      <button
        ref={triggerRef}
        type="button"
        aria-label={
          unread !== null && unread > 0
            ? `Open reminders preview, ${unread} unread`
            : "Open reminders preview"
        }
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="reminder-preview"
        onClick={() => setOpen((o) => !o)}
        className="relative flex min-h-11 min-w-11 items-center justify-center rounded p-1.5 text-slate-600 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
      >
        <Bell className="h-5 w-5 xl:hidden" />
        <ChevronDown
          aria-hidden
          className={`hidden h-4 w-4 transition-transform xl:block ${open ? "rotate-180" : ""}`}
        />
        {unread !== null && unread > 0 && (
          <span
            aria-hidden
            className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-teal-600 px-1 text-[10px] font-semibold leading-none text-white xl:hidden"
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {open && (
        <div
          ref={panelRef}
          id="reminder-preview"
          role="dialog"
          aria-label="Notifications"
          className="absolute right-0 top-full z-50 mt-1 w-96 max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg max-xl:fixed max-xl:left-3 max-xl:right-3 max-xl:top-16 max-xl:w-auto"
        >
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
            <span className="text-sm font-semibold text-slate-900">
              Reminders
            </span>
            <button
              type="button"
              aria-label="Refresh reminders"
              onClick={() => void refresh()}
              className="flex min-h-11 min-w-11 items-center justify-center rounded text-slate-500 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
          <div className="max-h-96 overflow-y-auto">
            {state.kind === "loading" && (
              <p className="px-4 py-6 text-center text-sm text-slate-500">
                Loading…
              </p>
            )}
            {state.kind === "error" && (
              <div className="px-4 py-6 text-center">
                <p className="text-sm font-medium text-slate-900">
                  Reminders could not be loaded
                </p>
                <button
                  type="button"
                  onClick={() => void refresh()}
                  className="mt-3 inline-flex min-h-11 items-center rounded-lg border border-slate-200 px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                >
                  Retry
                </button>
              </div>
            )}
            {state.kind === "ok" && itemCount === 0 && (
              <p className="px-4 py-6 text-center text-sm text-slate-500">
                Nothing due right now
              </p>
            )}
            {state.kind === "ok" && dueWork.length > 0 && work && (
              <>
                <p className="border-b border-slate-100 bg-slate-50 px-4 py-1.5 text-xs font-medium text-slate-500">
                  Work queue
                </p>
                {dueWork.map((task) => {
                  const unreadForViewer = task.alert.unreadDue || task.alert.escalationRelevantToViewer;
                  return (
                    <div
                      key={task.stateKey}
                      className={`flex items-start gap-2 border-b border-slate-100 px-4 py-3 ${
                        unreadForViewer ? "bg-teal-50/40" : ""
                      }`}
                    >
                      {unreadForViewer && (
                        <span
                          aria-hidden
                          className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-teal-500"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="mb-0.5 text-xs font-medium text-slate-500">
                          {workStageLabel(task)}
                          {task.assignment.assigneeProfileId === null ? " · Shared" : ""}
                          {task.alert.escalationRelevantToViewer ? " · Needs admin attention" : ""}
                        </p>
                        <Link
                          href={workTaskHref(task)}
                          scroll={false}
                          onClick={() => setOpen(false)}
                          className="block truncate text-sm font-medium text-slate-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                        >
                          {task.action}
                        </Link>
                        <p className="truncate text-xs text-slate-500">
                          {task.customerName} · {task.reference} · due {task.dueOn}
                        </p>
                      </div>
                      <WorkTaskReadToggle
                        compact
                        stateKey={task.stateKey}
                        expectedTaskVersion={task.assignment.ownershipVersion}
                        expectedStreamVersion={task.assignment.streamOwnershipVersion}
                        settingsVersion={work.settings.version}
                        readOn={task.alert.readOn}
                        today={work.today}
                      />
                    </div>
                  );
                })}
              </>
            )}
            {state.kind === "ok" && dueLegacy.length > 0 && (
              <>
                <p className="border-b border-slate-100 bg-slate-50 px-4 py-1.5 text-xs font-medium text-slate-500">
                  Other reminders
                </p>
                {dueLegacy.map((r) => (
                  <div
                    key={r.key}
                    className={`flex items-start gap-2 border-b border-slate-100 px-4 py-3 last:border-0 ${
                      r.read ? "" : "bg-teal-50/40"
                    }`}
                  >
                    {!r.read && (
                      <span
                        aria-hidden
                        className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-teal-500"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <span className="mb-0.5 inline-block rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600">
                        {r.fn === "presales" ? "Pre-sales" : "Post-sales"}
                      </span>
                      <Link
                        href={r.href}
                        onClick={() => setOpen(false)}
                        className="block truncate text-sm font-medium text-slate-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                      >
                        {r.action}
                      </Link>
                      <p className="truncate text-xs text-slate-500">
                        {r.customerName} · {r.reference} · due {r.initialDue}
                      </p>
                    </div>
                    <ReminderReadToggle
                      compact
                      reminderKey={r.key}
                      read={r.read}
                    />
                  </div>
                ))}
              </>
            )}
          </div>
          <div className="border-t border-slate-100 px-4 py-2.5">
            <Link
              href={viewAllHref}
              scroll={false}
              onClick={() => setOpen(false)}
              className="flex min-h-11 items-center justify-center text-center text-sm font-medium text-teal-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            >
              View all reminders
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
