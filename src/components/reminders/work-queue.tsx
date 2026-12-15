"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, SlidersHorizontal } from "lucide-react";

import { ReminderReadToggle } from "@/components/reminders/read-toggle";
import type {
  LoadedReminder,
  RemindersPayload,
} from "@/lib/reminders/engine";
import type { UserRole } from "@/lib/db/schema";
import type {
  ReminderWorkLoadedTask,
  ReminderWorkStage,
} from "@/lib/reminders/work-types";

import { ReminderWorkDetail } from "./work-detail";

type ViewMode = "mine" | "team";
type StageFilter = "all" | ReminderWorkStage;

const STAGES: { value: StageFilter; label: string }[] = [
  { value: "all", label: "All stages" },
  { value: "pre_appointment", label: "Pre-appointment" },
  { value: "post_appointment", label: "Post-appointment" },
  { value: "post_sales", label: "Post-sales" },
];

const inputClass =
  "min-h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500";
const secondaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50";

function writeQuery(updates: Record<string, string | null>) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === "") url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  const query = url.searchParams.toString();
  window.history.replaceState(null, "", query ? `${url.pathname}?${query}` : url.pathname);
}

function normaliseView(value: string | undefined): ViewMode {
  return value === "team" ? "team" : "mine";
}

function normaliseStage(value: string | undefined): StageFilter {
  return STAGES.some((stage) => stage.value === value)
    ? (value as StageFilter)
    : "all";
}

function ownerName(
  task: ReminderWorkLoadedTask,
  names: Map<string, string>,
): string {
  return task.assignment.assigneeProfileId
    ? (names.get(task.assignment.assigneeProfileId) ?? "Unnamed team member")
    : "Unassigned";
}

function groupTasks(tasks: ReminderWorkLoadedTask[]) {
  return {
    overdue: tasks.filter((task) => task.group === "overdue"),
    today: tasks.filter((task) => task.group === "today"),
    upcoming: tasks.filter((task) => task.group === "upcoming"),
  };
}

function MobileTaskRow({
  task,
  duplicate,
  team,
  names,
  onSelect,
}: {
  task: ReminderWorkLoadedTask;
  duplicate: boolean;
  team: boolean;
  names: Map<string, string>;
  onSelect: (stateKey: string, trigger: HTMLButtonElement) => void;
}) {
  return (
    <button
      type="button"
      onClick={(event) => onSelect(task.stateKey, event.currentTarget)}
      className="flex min-h-11 w-full items-center gap-3 border-b border-slate-100 px-4 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500"
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-slate-900">
          {task.action}
        </span>
        <span className="mt-0.5 flex items-baseline text-xs text-slate-500">
          <span className="min-w-0 truncate">
            {task.customerName}
            {!team && duplicate ? ` · ${task.reference}` : ""}
          </span>
          {task.overdueDays > 0 && (
            <span className="ml-1 shrink-0 font-medium text-red-600">
              · {task.overdueDays} {task.overdueDays === 1 ? "day" : "days"} late
            </span>
          )}
        </span>
        {team && (
          <span className="mt-0.5 block break-words text-xs text-slate-500">
            {ownerName(task, names)} · {task.reference}
          </span>
        )}
      </span>
      <ChevronRight className="h-5 w-5 shrink-0 text-slate-400" aria-hidden />
    </button>
  );
}

function DesktopTaskRow({
  task,
  selected,
  names,
  onSelect,
}: {
  task: ReminderWorkLoadedTask;
  selected: boolean;
  names: Map<string, string>;
  onSelect: (stateKey: string, trigger: HTMLButtonElement) => void;
}) {
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={(event) => onSelect(task.stateKey, event.currentTarget)}
      className={`block min-h-11 w-full border-t border-slate-100 px-4 py-3 text-left first:border-t-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 ${
        selected ? "bg-teal-50 shadow-[inset_3px_0_0_0] shadow-teal-600" : "hover:bg-slate-50"
      }`}
    >
      <span className="flex items-start justify-between gap-4">
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-slate-900">
            {task.action}
          </span>
          <span className="mt-1 block truncate text-xs text-slate-500">
            {task.customerName} · {task.reference}
          </span>
        </span>
        <span className="shrink-0 text-right text-xs">
          <span className={`block font-medium ${task.overdueDays > 0 ? "text-red-600" : "text-slate-800"}`}>
            {task.overdueDays > 0
              ? `${task.overdueDays} ${task.overdueDays === 1 ? "day" : "days"} late`
              : task.group === "today"
                ? "Due today"
                : `Due ${task.dueOn}`}
          </span>
          <span className="mt-1 block text-slate-500">{ownerName(task, names)}</span>
        </span>
      </span>
    </button>
  );
}

function LegacyRows({
  rows,
  canSeePreSales,
}: {
  rows: LoadedReminder[];
  canSeePreSales: boolean;
}) {
  if (rows.length === 0) return null;

  return (
    <details className="group mt-6 rounded-lg border border-slate-200 bg-white">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between px-4 text-sm font-semibold text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 [&::-webkit-details-marker]:hidden">
        Other reminders ({rows.length})
        <ChevronRight className="h-4 w-4 text-slate-400 transition group-open:rotate-90" aria-hidden />
      </summary>
      <div className="border-t border-slate-100">
        <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-slate-500">
            Older reminders that are not part of the main queue.
          </p>
          <nav aria-label="Previous reminder lists" className="flex flex-wrap gap-3 text-sm">
            {canSeePreSales && (
              <Link
                href="/reminders?legacy=1&fn=presales"
                className="inline-flex min-h-11 items-center font-medium text-teal-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 sm:min-h-0"
              >
                Pre-sales list
              </Link>
            )}
            <Link
              href="/reminders?legacy=1&fn=postsales"
              className="inline-flex min-h-11 items-center font-medium text-teal-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 sm:min-h-0"
            >
              Post-sales list
            </Link>
          </nav>
        </div>
        <ul className="divide-y divide-slate-100 border-t border-slate-100">
          {rows.map((row) => (
            <li key={row.key} className="px-4 py-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-900">
                    {row.action}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-slate-500">
                    {row.customerName} · {row.reference} · {row.ruleLabel} · due {row.initialDue}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {row.isDue ? (
                    <ReminderReadToggle compact reminderKey={row.key} read={row.read} />
                  ) : (
                    <span className="text-xs text-slate-400">Not due yet</span>
                  )}
                  <Link
                    href={row.href}
                    className="inline-flex min-h-11 items-center text-sm font-medium text-teal-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                  >
                    Open
                  </Link>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

export function ReminderWorkQueue({
  payload,
  viewerProfileId,
  viewerRole,
  isAdmin,
}: {
  payload: RemindersPayload;
  viewerProfileId: string;
  viewerRole: UserRole;
  isAdmin: boolean;
}) {
  const work = payload.work;
  const searchParams = useSearchParams();
  const incomingView = normaliseView(searchParams.get("view") ?? undefined);
  const incomingStage = normaliseStage(searchParams.get("stage") ?? undefined);
  const requestedAssignee = searchParams.get("assignee") || "all";
  const incomingAssignee =
    incomingView === "mine" && requestedAssignee !== "all" && requestedAssignee !== viewerProfileId
      ? "all"
      : requestedAssignee;
  const incomingSearch = searchParams.get("q") ?? "";
  const incomingTask = searchParams.get("task") || null;
  const incomingQueryKey = [
    incomingView,
    incomingStage,
    incomingAssignee,
    incomingSearch,
    incomingTask ?? "",
  ].join("\u001f");
  const [appliedQueryKey, setAppliedQueryKey] = useState(incomingQueryKey);
  const [view, setView] = useState<ViewMode>(incomingView);
  const [stage, setStage] = useState<StageFilter>(incomingStage);
  const [assignee, setAssignee] = useState(incomingAssignee);
  const [search, setSearch] = useState(incomingSearch);
  const [selectedKey, setSelectedKey] = useState<string | null>(incomingTask);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const lastTriggerRef = useRef<HTMLButtonElement | null>(null);
  const previousSelectedKeyRef = useRef<string | null>(incomingTask);

  if (appliedQueryKey !== incomingQueryKey) {
    setAppliedQueryKey(incomingQueryKey);
    setView(incomingView);
    setStage(incomingStage);
    setAssignee(incomingAssignee);
    setSearch(incomingSearch);
    setSelectedKey(incomingTask);
  }

  const names = useMemo(
    () =>
      new Map(
        (work?.directory ?? []).map((entry) => [
          entry.profileId,
          entry.fullName ?? "Unnamed team member",
        ]),
      ),
    [work?.directory],
  );

  function updateView(next: ViewMode) {
    const clearsIncompatibleAssignee =
      next === "mine" && assignee !== "all" && assignee !== viewerProfileId;
    setView(next);
    if (clearsIncompatibleAssignee) setAssignee("all");
    writeQuery({
      view: next === "mine" ? null : next,
      ...(clearsIncompatibleAssignee ? { assignee: null } : {}),
    });
  }

  function updateStage(next: StageFilter) {
    setStage(next);
    writeQuery({ stage: next === "all" ? null : next });
  }

  function updateAssignee(next: string) {
    const needsTeamView = next !== "all" && next !== viewerProfileId;
    setAssignee(next);
    if (needsTeamView && view !== "team") setView("team");
    writeQuery({
      assignee: next === "all" ? null : next,
      ...(needsTeamView ? { view: "team" } : {}),
    });
  }

  function updateSearch(next: string) {
    setSearch(next);
    writeQuery({ q: next.trim() ? next : null });
  }

  function resetFilters() {
    setStage("all");
    setAssignee("all");
    setSearch("");
    writeQuery({ stage: null, assignee: null, q: null });
  }

  function selectTask(stateKey: string, trigger?: HTMLButtonElement) {
    if (trigger) lastTriggerRef.current = trigger;
    setSelectedKey(stateKey);
    writeQuery({ task: stateKey });
  }

  function closeTask() {
    setSelectedKey(null);
    writeQuery({ task: null });
    window.setTimeout(() => lastTriggerRef.current?.focus(), 0);
  }

  useEffect(() => {
    const previousSelectedKey = previousSelectedKeyRef.current;
    previousSelectedKeyRef.current = selectedKey;
    if (!selectedKey) {
      if (previousSelectedKey) {
        window.setTimeout(() => lastTriggerRef.current?.focus(), 0);
      }
      return;
    }
    const focusTimer = window.setTimeout(() => {
      const close = document.querySelector<HTMLElement>("[data-reminder-detail-close]");
      if (close && close.offsetParent !== null) close.focus();
    }, 0);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeTask();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKey);
    };
  }, [selectedKey]);

  const openTasks = useMemo(
    () => (work?.tasks ?? []).filter((task) => task.completion.status === "open"),
    [work?.tasks],
  );

  const filteredTasks = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return openTasks.filter((task) => {
      if (view === "mine" && task.assignment.assigneeProfileId !== viewerProfileId) {
        return false;
      }
      if (stage !== "all" && task.stage !== stage) return false;
      if (assignee === "unassigned" && task.assignment.assigneeProfileId !== null) {
        return false;
      }
      if (
        assignee !== "all" &&
        assignee !== "unassigned" &&
        task.assignment.assigneeProfileId !== assignee
      ) {
        return false;
      }
      if (!needle) return true;
      return [task.action, task.customerName, task.reference]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [openTasks, view, stage, assignee, search, viewerProfileId]);

  const grouped = useMemo(() => groupTasks(filteredTasks), [filteredTasks]);
  const duplicateKeys = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of filteredTasks) {
      const key = `${task.customerName}\n${task.action}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set(
      [...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key),
    );
  }, [filteredTasks]);

  const selectedTask = selectedKey
    ? (work?.tasks ?? []).find((task) => task.stateKey === selectedKey) ?? null
    : null;

  const timeline = useMemo(() => {
    if (!selectedTask || !work) return [];
    const positions = new Map(
      work.milestones.map((milestone) => [milestone.milestone, milestone.sortPosition]),
    );
    return work.tasks
      .filter((task) => task.href === selectedTask.href)
      .sort(
        (a, b) =>
          (positions.get(a.milestone) ?? 999) - (positions.get(b.milestone) ?? 999) ||
          a.dueOn.localeCompare(b.dueOn) ||
          a.stateKey.localeCompare(b.stateKey),
      );
  }, [selectedTask, work]);

  if (!work) return null;

  const hasActiveFilters = stage !== "all" || assignee !== "all" || search.trim().length > 0;
  const activeFilterCount =
    (stage !== "all" ? 1 : 0) +
    (assignee !== "all" ? 1 : 0) +
    (search.trim().length > 0 ? 1 : 0);
  const filterControls = (idPrefix: string) => (
    <div className="grid gap-3 sm:grid-cols-3">
      <label htmlFor={`${idPrefix}-stage`} className="block">
        <span className="mb-1 block text-xs font-medium text-slate-600">Stage</span>
        <select
          id={`${idPrefix}-stage`}
          value={stage}
          onChange={(event) => updateStage(event.target.value as StageFilter)}
          className={inputClass}
        >
          {STAGES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <label htmlFor={`${idPrefix}-assignee`} className="block">
        <span className="mb-1 block text-xs font-medium text-slate-600">Assignee</span>
        <select
          id={`${idPrefix}-assignee`}
          value={assignee}
          onChange={(event) => updateAssignee(event.target.value)}
          className={inputClass}
        >
          <option value="all">Everyone</option>
          <option value="unassigned">Unassigned</option>
          {work.directory.map((entry) => (
            <option key={entry.profileId} value={entry.profileId}>
              {entry.fullName ?? "Unnamed team member"}
            </option>
          ))}
        </select>
      </label>
      <label htmlFor={`${idPrefix}-search`} className="block">
        <span className="mb-1 block text-xs font-medium text-slate-600">Search</span>
        <input
          id={`${idPrefix}-search`}
          type="search"
          value={search}
          onChange={(event) => updateSearch(event.target.value)}
          placeholder="Customer, reference or action"
          className={inputClass}
        />
      </label>
    </div>
  );

  const viewSelector = (compact: boolean) => (
    <div
      role="group"
      aria-label="Reminder ownership"
      className={`grid grid-cols-2 rounded-lg border border-slate-200 bg-white p-1 ${compact ? "" : "w-44"}`}
    >
      {(["mine", "team"] as const).map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={view === option}
          onClick={() => updateView(option)}
          className={`min-h-11 rounded-md px-3 text-sm font-medium capitalize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${
            view === option ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100"
          }`}
        >
          {option === "mine" ? "Mine" : "Team"}
        </button>
      ))}
    </div>
  );

  const detailFor = selectedTask ? (
    <ReminderWorkDetail
      key={selectedTask.stateKey}
      task={selectedTask}
      timeline={timeline}
      work={work}
      viewerProfileId={viewerProfileId}
      viewerRole={viewerRole}
      presentation="desktop"
      onClose={closeTask}
      onSelectTask={(stateKey) => selectTask(stateKey)}
    />
  ) : null;

  const missingSelected = selectedKey && !selectedTask;

  return (
    <>
      <div className="-mx-4 border-b border-slate-200 bg-white px-4 md:hidden">
        <div className="flex min-h-14 items-center justify-between gap-3">
          <h1 className="text-xl font-bold text-slate-900">Reminders</h1>
          <button
            type="button"
            aria-label={`${mobileFiltersOpen ? "Hide" : "Show"} reminder filters${
              activeFilterCount > 0 ? `, ${activeFilterCount} active` : ""
            }`}
            aria-expanded={mobileFiltersOpen}
            aria-controls="mobile-reminder-filters"
            onClick={() => setMobileFiltersOpen((open) => !open)}
            className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
          >
            <SlidersHorizontal className="h-5 w-5" aria-hidden />
            {activeFilterCount > 0 && (
              <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-teal-600 px-1 text-xs font-semibold text-white" aria-hidden>
                {activeFilterCount}
              </span>
            )}
          </button>
        </div>
        <div className="pb-3">{viewSelector(true)}</div>
        {mobileFiltersOpen && (
          <div id="mobile-reminder-filters" className="border-t border-slate-100 py-3">
            {filterControls("mobile")}
            <button
              type="button"
              onClick={resetFilters}
              disabled={!hasActiveFilters}
              className={`${secondaryButtonClass} mt-3 w-full`}
            >
              Reset filters
            </button>
          </div>
        )}
      </div>

      <div className="md:hidden">
        {filteredTasks.length === 0 ? (
          <div className="bg-white px-4 py-8 text-center">
            <p className="text-sm font-medium text-slate-900">No reminders match</p>
            <p className="mt-1 text-sm text-slate-500">
              {hasActiveFilters ? "Clear the filters to see more work." : "There is no open work in this view."}
            </p>
            {hasActiveFilters && (
              <button type="button" onClick={resetFilters} className={`${secondaryButtonClass} mt-4`}>
                Reset filters
              </button>
            )}
          </div>
        ) : (
          <>
            {(["overdue", "today"] as const).map((group) =>
              grouped[group].length === 0 ? null : (
                <section key={group} aria-labelledby={`mobile-${group}`} className="bg-white">
                  <h2 id={`mobile-${group}`} className="border-b border-slate-100 px-4 pb-2 pt-4 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    {group === "overdue" ? "Overdue" : "Today"} ({grouped[group].length})
                  </h2>
                  <div>
                    {grouped[group].map((task) => (
                      <MobileTaskRow
                        key={task.stateKey}
                        task={task}
                        duplicate={duplicateKeys.has(`${task.customerName}\n${task.action}`)}
                        team={view === "team"}
                        names={names}
                        onSelect={selectTask}
                      />
                    ))}
                  </div>
                </section>
              ),
            )}
            {grouped.upcoming.length > 0 && (
              <details className="border-t border-slate-100 bg-white">
                <summary className="flex min-h-11 cursor-pointer items-center justify-between px-4 text-sm font-medium text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500">
                  Upcoming ({grouped.upcoming.length})
                  <ChevronRight className="h-4 w-4 text-slate-400" aria-hidden />
                </summary>
                <div className="border-t border-slate-100">
                  {grouped.upcoming.map((task) => (
                    <MobileTaskRow
                      key={task.stateKey}
                      task={task}
                      duplicate={duplicateKeys.has(`${task.customerName}\n${task.action}`)}
                      team={view === "team"}
                      names={names}
                      onSelect={selectTask}
                    />
                  ))}
                </div>
              </details>
            )}
          </>
        )}
      </div>

      <div className="hidden md:block">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Reminders</h1>
            <p className="mt-1 text-sm text-slate-500">
              Open follow-up, production, delivery and installation work.
            </p>
          </div>
          {isAdmin && (
            <Link
              href="/admin/reminders"
              className="inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            >
              Configure reminders
            </Link>
          )}
        </div>

        <div className="mb-4 rounded-lg border border-slate-200 bg-white p-3">
          <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
            <nav aria-label="Reminder stages" className="flex overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-1">
              {STAGES.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={stage === option.value}
                  onClick={() => updateStage(option.value)}
                  className={`min-h-11 whitespace-nowrap rounded-md px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${
                    stage === option.value
                      ? "bg-slate-900 text-white"
                      : "text-slate-600 hover:bg-white hover:text-slate-900"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </nav>
            <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
              {viewSelector(false)}
              <div className="grid gap-3 sm:grid-cols-2 lg:w-[28rem]">
                <label htmlFor="desktop-assignee" className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-600">Assignee</span>
                  <select
                    id="desktop-assignee"
                    value={assignee}
                    onChange={(event) => updateAssignee(event.target.value)}
                    className={inputClass}
                  >
                    <option value="all">Everyone</option>
                    <option value="unassigned">Unassigned</option>
                    {work.directory.map((entry) => (
                      <option key={entry.profileId} value={entry.profileId}>
                        {entry.fullName ?? "Unnamed team member"}
                      </option>
                    ))}
                  </select>
                </label>
                <label htmlFor="desktop-search" className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-600">Search</span>
                  <input
                    id="desktop-search"
                    type="search"
                    value={search}
                    onChange={(event) => updateSearch(event.target.value)}
                    placeholder="Customer, reference or action"
                    className={inputClass}
                  />
                </label>
              </div>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-[58fr_42fr]">
          <div className="min-w-0">
            {filteredTasks.length === 0 ? (
              <div className="rounded-lg border border-slate-200 bg-white px-4 py-10 text-center">
                <p className="text-sm font-medium text-slate-900">No reminders match</p>
                <p className="mt-1 text-sm text-slate-500">
                  {hasActiveFilters ? "Clear the filters to see more work." : "There is no open work in this view."}
                </p>
                {hasActiveFilters && (
                  <button type="button" onClick={resetFilters} className={`${secondaryButtonClass} mt-4`}>
                    Reset filters
                  </button>
                )}
              </div>
            ) : (
              (["overdue", "today", "upcoming"] as const).map((group) =>
                grouped[group].length === 0 ? null : (
                  <section key={group} className="mb-4 overflow-hidden rounded-lg border border-slate-200 bg-white" aria-labelledby={`desktop-${group}`}>
                    <h2 id={`desktop-${group}`} className="border-b border-slate-100 bg-slate-50 px-4 py-2.5 text-sm font-semibold text-slate-700">
                      {group === "overdue" ? "Overdue" : group === "today" ? "Today" : "Upcoming"}
                      <span className="ml-1 font-normal text-slate-400">({grouped[group].length})</span>
                    </h2>
                    <div>
                      {grouped[group].map((task) => (
                        <DesktopTaskRow
                          key={task.stateKey}
                          task={task}
                          selected={selectedKey === task.stateKey}
                          names={names}
                          onSelect={selectTask}
                        />
                      ))}
                    </div>
                  </section>
                ),
              )
            )}
          </div>

          <aside className="min-w-0">
            <div className="sticky top-4 h-[calc(100dvh-8rem)] overflow-hidden rounded-lg border border-slate-200 bg-white">
              {selectedTask ? (
                detailFor
              ) : missingSelected ? (
                <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                  <p className="text-sm font-medium text-slate-900">Linked reminder is not visible</p>
                  <p className="mt-1 text-sm text-slate-500">
                    It may have been completed or access may have changed.
                  </p>
                  <button type="button" onClick={closeTask} className={`${secondaryButtonClass} mt-4`}>
                    Back to queue
                  </button>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center p-6 text-center">
                  <div>
                    <p className="text-sm font-medium text-slate-900">Select a reminder</p>
                    <p className="mt-1 text-sm text-slate-500">
                      The task detail and record timeline appear here.
                    </p>
                  </div>
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>

      {selectedKey && (
        <div className="fixed inset-0 z-50 bg-white md:hidden" role="dialog" aria-modal="true" aria-label="Reminder detail">
          {selectedTask ? (
            <ReminderWorkDetail
              key={selectedTask.stateKey}
              task={selectedTask}
              timeline={timeline}
              work={work}
              viewerProfileId={viewerProfileId}
              viewerRole={viewerRole}
              presentation="mobile"
              onClose={closeTask}
              onSelectTask={(stateKey) => selectTask(stateKey)}
            />
          ) : (
            <div className="flex h-full flex-col">
              <div className="border-b border-slate-200 px-4 py-3">
                <button
                  type="button"
                  data-reminder-detail-close
                  onClick={closeTask}
                  className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                >
                  Back
                </button>
              </div>
              <div className="flex flex-1 items-center justify-center p-6 text-center">
                <div>
                  <p className="text-sm font-medium text-slate-900">Linked reminder is not visible</p>
                  <p className="mt-1 text-sm text-slate-500">
                    It may have been completed or access may have changed.
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <LegacyRows rows={payload.occurrences} canSeePreSales={payload.canSeePreSales} />
    </>
  );
}
