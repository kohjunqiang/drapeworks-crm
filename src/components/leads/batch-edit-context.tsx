"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";

import { resolveLeadWorkspaceParams, workspaceQueryKey } from "@/lib/leads/workspace-filters";
import {
  BATCH_EDITABLE_FIELDS, BATCH_DRAFT_MAX_LEADS,
  batchContextKey, batchDraftStorageKey, buildPatch, changedFields, parseStoredDrafts,
  pruneForeignDraftKeys, pruneLeadErrors, reapplyChangedValues, valuesFromSnapshot,
  type BatchEditableField, type BatchDraftValues, type LeadBatchError, type LeadBatchSnapshot,
} from "@/lib/leads/batch-draft";
import {
  areLeadTargetsVisible, matchesOpenedLeadSelection, useLeadSelection,
  type LeadBulkSelectionTarget, type LeadBulkSelectionValue,
} from "@/components/leads/use-lead-selection";

export const LEAD_WORKSPACE_NAVIGATION = "leads:workspace-navigation";
const LEAD_HISTORY_INDEX = "__leadHistoryIndex";
const RESELECT_MESSAGE = "Some selected leads moved or changed. Close the grid and reselect the current leads before saving.";

export const batchFieldDomId = (id: string, field: string) => `batch-field-grid-${id}-${field}`;
export const MAIN_GRID_FIELDS: readonly BatchEditableField[] = ["funnel_stage", "next_action_date", "closure_reason", "action_detail"];

type LeadNavigationOptions = { from?: string; filter?: boolean };
type LeadBrowserLocation = { href: string; index: number; length: number };
type GridTarget = LeadBulkSelectionTarget & { grid_updated_at: string };

type BatchEntry = {
  snapshot: LeadBatchSnapshot;
  exactVersion: string;
  baseline: BatchDraftValues;
  values: BatchDraftValues;
  expanded: boolean;
  errors: Record<string, string>;
  conflict?: LeadBatchSnapshot;
};

type GridSession = {
  actorId: string;
  scopeKey: string;
  location: LeadBrowserLocation;
  storageKey: string;
  legacyKey?: string;
  targets: readonly GridTarget[];
  entries: Record<string, BatchEntry>;
  loading: boolean;
  message?: string;
  storageFailed?: boolean;
};

type StoredEntry = {
  baseline: BatchDraftValues;
  values: BatchDraftValues;
  updatedAt: string;
  exactVersion?: string;
};

type StoredGrid = { key: string; entries: Record<string, StoredEntry>; order: string[] };

export type LeadWorkspaceSelection = LeadBulkSelectionValue & {
  busy: boolean;
  gridActive: boolean;
  beginWrite: () => boolean;
  finishWrite: (refresh?: boolean) => void;
};

export function runSafeCardModeTransition(busy: boolean, gridActive: boolean, transition: () => void): boolean {
  if (busy || gridActive) return false;
  transition();
  return true;
}

interface BatchEditContextValue {
  selection: LeadWorkspaceSelection;
  grid: GridSession | null;
  changedCount: number;
  saving: boolean;
  storedCount: number;
  saveErrors: LeadBatchError[];
  openGrid: () => void;
  recoverGrid: () => void;
  discardStored: () => void;
  setField: (id: string, field: BatchEditableField, value: string) => void;
  setExpanded: (id: string, expanded: boolean) => void;
  resolveConflict: (id: string, mode: "discard" | "reapply") => void;
  saveAll: () => void;
  cancelAll: (keepDraft?: boolean) => void;
  guardNavigation: (href: string, options?: LeadNavigationOptions) => boolean;
}

const BatchEditContext = createContext<BatchEditContextValue | null>(null);

export function useBatchEdit() {
  return useContext(BatchEditContext);
}

export function useBatchEditGuard() {
  return useBatchEdit()?.guardNavigation;
}

function isDraftValues(value: unknown): value is BatchDraftValues {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return BATCH_EDITABLE_FIELDS.every(field => typeof record[field] === "string");
}

export function readStoredGrid(raw: string | null, now: number, legacyPage?: number) {
  type SerializedEntry = { loading?: boolean; page?: unknown; updatedAt?: unknown; exactVersion?: unknown; snapshot?: { id?: unknown; updated_at?: unknown }; baseline?: unknown; values?: unknown };
  try {
    const parsed = parseStoredDrafts<SerializedEntry>(raw, now);
    if (!parsed) return null;
    const entries = new Map<string, StoredEntry>();
    for (const id of new Set(parsed.order)) {
      const entry = parsed.entries[id];
      if (legacyPage !== undefined && (entry.page !== legacyPage || entry.snapshot?.id !== id)) continue;
      const updatedAt = legacyPage === undefined ? entry.updatedAt : entry.snapshot?.updated_at;
      if (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) continue;
      if (!isDraftValues(entry.baseline) || !isDraftValues(entry.values) || !changedFields(entry.baseline, entry.values).length) continue;
      if (legacyPage === undefined && typeof entry.exactVersion !== "string") continue;
      entries.set(id, {
        baseline: entry.baseline, values: entry.values, updatedAt,
        exactVersion: typeof entry.exactVersion === "string" ? entry.exactVersion : undefined,
      });
    }
    return entries.size ? { entries: Object.fromEntries(entries), order: [...entries.keys()] } : null;
  } catch {
    return null;
  }
}

export function legacyDraftContexts(search: string): string[] {
  const params = new URLSearchParams(search);
  params.delete("page");
  // Before Phase 2, a bare Leads URL opened the team queue. Only a clean,
  // explicit Team queue can recover those drafts without changing audience.
  if (!params.size) return [];
  const context = batchContextKey(params.toString());
  return context === "view=work" ? [context, ""] : [context];
}

export function gridSnapshotsMatch(targets: readonly GridTarget[], snapshots: readonly Pick<LeadBatchSnapshot, "id" | "is_archived" | "updated_at">[]): boolean {
  if (!targets.length || targets.length !== snapshots.length) return false;
  const byId = new Map(snapshots.map(snapshot => [snapshot.id, snapshot]));
  return byId.size === targets.length && targets.every(target => {
    const snapshot = byId.get(target.id);
    return snapshot && !snapshot.is_archived && snapshot.updated_at === target.grid_updated_at;
  });
}

function dirtyEntries(grid: GridSession | null): BatchEntry[] {
  return Object.values(grid?.entries ?? {}).filter(entry => changedFields(entry.baseline, entry.values).length > 0);
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function removeLegacyEntries(storage: DraftStorage, key: string, ids: readonly string[]) {
  const raw = storage.getItem(key);
  if (!raw) return;
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || !("order" in parsed) || !("entries" in parsed)
    || !Array.isArray(parsed.order) || !parsed.entries || typeof parsed.entries !== "object") return;
  const removed = new Set(ids);
  const order = parsed.order.filter(id => typeof id === "string" && !removed.has(id));
  if (!order.length) storage.removeItem(key);
  else {
    const entries = Object.fromEntries(Object.entries(parsed.entries).filter(([id]) => !removed.has(id)));
    storage.setItem(key, JSON.stringify({ ...parsed, order, entries }));
  }
}

export function persistGridDraft(getStorage: () => DraftStorage, key: string, entries: Record<string, StoredEntry>, now: number, legacy?: { key: string; ids: readonly string[] }): boolean {
  const order = Object.keys(entries);
  let storage: DraftStorage;
  try {
    storage = getStorage();
    if (order.length) storage.setItem(key, JSON.stringify({ entries, order, savedAt: now }));
    else storage.removeItem(key);
  } catch {
    return false;
  }
  // Delete a legacy copy only after its replacement is safely stored.
  if (legacy && order.length) {
    try { removeLegacyEntries(storage, legacy.key, legacy.ids); }
    catch { /* The replacement is already stored. Leave the legacy copy available. */ }
  }
  return true;
}

function storeDraft(grid: GridSession, dirty: BatchEntry[]): boolean {
  const entries = Object.fromEntries(dirty.map(entry => [entry.snapshot.id, {
    baseline: entry.baseline, values: entry.values, updatedAt: entry.snapshot.updated_at, exactVersion: entry.exactVersion,
  }]));
  return persistGridDraft(() => window.sessionStorage, grid.storageKey, entries, Date.now(), grid.legacyKey
    ? { key: grid.legacyKey, ids: grid.targets.map(target => target.id) } : undefined);
}

function deleteSavedGrid(grid: GridSession): boolean {
  try {
    const storage = window.sessionStorage;
    if (grid.legacyKey) removeLegacyEntries(storage, grid.legacyKey, grid.targets.map(target => target.id));
    storage.removeItem(grid.storageKey);
    return true;
  } catch {
    return false;
  }
}

function persistOpenGrid(grid: GridSession): GridSession {
  const dirty = dirtyEntries(grid);
  const stored = storeDraft(grid, dirty);
  return { ...grid, storageFailed: dirty.length > 0 && !stored };
}

function sameWorkspacePage(href: string, from: string) {
  try {
    const current = new URL(from);
    const next = new URL(href, current.origin);
    if (next.origin !== current.origin || next.pathname !== current.pathname) return false;
    const key = (url: URL) => {
      const params = resolveLeadWorkspaceParams(Object.fromEntries(url.searchParams));
      return workspaceQueryKey({ ...params, page: params.page ?? "1", pageSize: params.pageSize ?? "25" });
    };
    return key(next) === key(current);
  } catch {
    return false;
  }
}

function browserEntryIndex(): number | undefined {
  const browser = window as Window & { navigation?: { currentEntry?: NavigationHistoryEntry | null } };
  const index = browser.navigation?.currentEntry?.index;
  if (index !== undefined && index >= 0) return index;
  const state: unknown = window.history.state;
  if (state && typeof state === "object" && LEAD_HISTORY_INDEX in state && typeof state[LEAD_HISTORY_INDEX] === "number") return state[LEAD_HISTORY_INDEX];
}

function browserLocation(previous?: LeadBrowserLocation | null): LeadBrowserLocation {
  const { length } = window.history;
  const index = browserEntryIndex() ?? (previous ? previous.index + Math.max(length - previous.length, 0) : length - 1);
  return { href: window.location.href, index, length };
}

function useCardLayoutActive() {
  const [active, setActive] = useState(false);
  useLayoutEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const desktop = window.matchMedia("(min-width: 1100px)");
    const update = () => setActive(!desktop.matches);
    update();
    desktop.addEventListener("change", update);
    return () => desktop.removeEventListener("change", update);
  }, []);
  return active;
}

export function LeadBatchProvider({ children, currentPage, actorId, scopeKey, targets }: {
  children: ReactNode;
  currentPage: number;
  actorId: string;
  scopeKey: string;
  targets: readonly LeadBulkSelectionTarget[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const route = useRef<LeadBrowserLocation | null>(null);
  const returningTo = useRef<string | null>(null);
  const cardLayoutActive = useCardLayoutActive();
  const selection = useLeadSelection(targets, scopeKey, cardLayoutActive);
  const current = useRef({ targets, scopeKey, actorId, selection });
  useLayoutEffect(() => { current.current = { targets, scopeKey, actorId, selection }; });

  const [grid, setGrid] = useState<GridSession | null>(null);
  const gridRef = useRef<GridSession | null>(null);
  const [saveErrors, setSaveErrors] = useState<LeadBatchError[]>([]);
  const [stored, setStored] = useState<StoredGrid | null>(null);
  const readDraft = useCallback((): StoredGrid | null => {
    try {
      const storageKey = batchDraftStorageKey(actorId, `page:${scopeKey}`);
      const saved = readStoredGrid(window.sessionStorage.getItem(storageKey), Date.now());
      if (saved) return { key: storageKey, ...saved };
      for (const context of legacyDraftContexts(searchParams.toString())) {
        const key = batchDraftStorageKey(actorId, context);
        const legacy = readStoredGrid(window.sessionStorage.getItem(key), Date.now(), currentPage);
        if (legacy) return { key, ...legacy };
      }
      return null;
    } catch {
      return null;
    }
  }, [actorId, currentPage, scopeKey, searchParams]);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      try { pruneForeignDraftKeys(window.sessionStorage, actorId); } catch { /* storage blocked */ }
      if (!gridRef.current) setStored(readDraft());
    });
    return () => window.cancelAnimationFrame(frame);
  }, [actorId, readDraft]);

  const replaceGrid = useCallback((next: GridSession | null) => {
    gridRef.current = next;
    setGrid(next);
  }, []);

  const [writing, setWriting] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const locked = useRef(false);
  const busy = writing || refreshing;
  useLayoutEffect(() => { if (!busy) locked.current = false; }, [busy]);
  const claimWrite = useCallback(() => {
    if (locked.current) return false;
    locked.current = true;
    setWriting(true);
    return true;
  }, []);
  const beginWrite = useCallback(() => !gridRef.current && claimWrite(), [claimWrite]);
  const finishWrite = useCallback((refresh = true) => {
    if (refresh) startRefresh(() => router.refresh());
    else locked.current = false;
    setWriting(false);
  }, [router]);

  const enterCardMode = useCallback(() => {
    runSafeCardModeTransition(busy || locked.current, Boolean(gridRef.current), () => current.current.selection.enterCardMode());
  }, [busy]);

  const exitCardMode = useCallback(() => {
    runSafeCardModeTransition(busy || locked.current, Boolean(gridRef.current), () => current.current.selection.exitCardMode());
  }, [busy]);

  const loadGrid = async (opened: readonly LeadBulkSelectionTarget[], recovery?: StoredGrid) => {
    const page = current.current;
    if (gridRef.current || locked.current || !opened.length || opened.length > BATCH_DRAFT_MAX_LEADS) return;
    const gridTargets = opened.filter((target): target is GridTarget => Boolean(target.grid_updated_at));
    if (gridTargets.length !== opened.length || !areLeadTargetsVisible(gridTargets, page.targets)) {
      toast.error("The selected leads changed. Reselect them to open the grid.");
      return;
    }
    const storageKey = batchDraftStorageKey(actorId, `page:${page.scopeKey}`);
    const opening: GridSession = {
      actorId, scopeKey: page.scopeKey, location: browserLocation(route.current), storageKey,
      legacyKey: recovery && recovery.key !== storageKey ? recovery.key : undefined,
      targets: gridTargets, entries: {}, loading: true,
    };
    const isOpening = () => gridRef.current === opening;
    setSaveErrors([]);
    replaceGrid(opening);
    try {
      const { getLeadBatchEditData } = await import("@/lib/actions/leads-batch");
      const { leads } = await getLeadBatchEditData({ lead_ids: gridTargets.map(target => target.id) });
      if (!isOpening()) return;
      const now = current.current;
      if (now.actorId !== opening.actorId || now.scopeKey !== opening.scopeKey || !sameWorkspacePage(window.location.href, opening.location.href)
        || !areLeadTargetsVisible(gridTargets, now.targets)
        || (!recovery && !matchesOpenedLeadSelection(gridTargets, now.selection.selectedTargets)) || !gridSnapshotsMatch(gridTargets, leads)) {
        replaceGrid(null);
        toast.error("Some selected leads changed before the grid loaded. Refresh and reselect them.");
        return;
      }
      const byId = new Map(leads.map(lead => [lead.id, lead]));
      const entries = Object.fromEntries(gridTargets.flatMap(target => {
        const snapshot = byId.get(target.id);
        if (!snapshot) return [];
        const saved = recovery?.entries[target.id];
        const baseline = valuesFromSnapshot(snapshot);
        const exactVersion = saved?.exactVersion ?? target.expected_updated_at;
        const changed = saved && (saved.updatedAt !== snapshot.updated_at || exactVersion !== target.expected_updated_at);
        const entry: BatchEntry = saved
          ? { snapshot: { ...snapshot, updated_at: saved.updatedAt }, exactVersion, baseline: saved.baseline, values: saved.values, expanded: true, errors: {}, conflict: changed ? snapshot : undefined }
          : { snapshot, exactVersion, baseline, values: baseline, expanded: false, errors: {} };
        return [[snapshot.id, entry]];
      }));
      const ready = { ...opening, entries, loading: false };
      if (recovery) {
        now.selection.restoreSelection(gridTargets);
        setStored(null);
      }
      replaceGrid(recovery ? persistOpenGrid(ready) : ready);
    } catch {
      if (!isOpening()) return;
      replaceGrid(null);
      toast.error("Could not load the selected leads. Try again.");
    }
  };

  const updateEntry = (id: string, update: (entry: BatchEntry) => BatchEntry) => {
    const active = gridRef.current;
    if (!active || locked.current || !active.entries[id]) return;
    const next = { ...active, entries: { ...active.entries, [id]: update(active.entries[id]) } };
    replaceGrid(persistOpenGrid(next));
  };

  const setField = (id: string, field: BatchEditableField, value: string) => {
    if (gridRef.current?.entries[id]?.values[field] === value) return;
    updateEntry(id, entry => {
      const errors = { ...entry.errors };
      delete errors[field];
      return { ...entry, values: { ...entry.values, [field]: value }, errors };
    });
    setSaveErrors(previous => pruneLeadErrors(previous, id, field));
  };

  const resolveConflict = (id: string, mode: "discard" | "reapply") => {
    const active = gridRef.current;
    const entry = active?.entries[id];
    const latest = entry?.conflict;
    const page = current.current;
    if (!active || !entry || !latest || locked.current) return;
    const target = page.targets.find((row): row is GridTarget => row.id === id && Boolean(row.grid_updated_at));
    if (page.scopeKey !== active.scopeKey || !target || target.grid_updated_at !== latest.updated_at) {
      toast.error("The latest version is no longer on this page. Keep the draft and reselect the lead from its current view.");
      return;
    }
    const baseline = valuesFromSnapshot(latest);
    const values = mode === "discard" ? baseline : reapplyChangedValues(baseline, entry.baseline, entry.values);
    const refreshedTargets = active.targets.map(row => row.id === id ? target : row);
    const next = {
      ...active, targets: refreshedTargets, message: undefined,
      entries: { ...active.entries, [id]: { ...entry, snapshot: latest, exactVersion: target.expected_updated_at, baseline, values, errors: {}, conflict: undefined } },
    };
    page.selection.restoreSelection(refreshedTargets);
    replaceGrid(persistOpenGrid(next));
    setSaveErrors(previous => pruneLeadErrors(previous, id));
  };

  const saveAll = async () => {
    const active = gridRef.current;
    const page = current.current;
    if (!active || active.loading || locked.current) return;
    const changed = dirtyEntries(active);
    if (!changed.length) return;
    if (active.scopeKey !== page.scopeKey || active.actorId !== page.actorId || !sameWorkspacePage(window.location.href, active.location.href)
      || !matchesOpenedLeadSelection(active.targets, page.selection.selectedTargets)
      || !areLeadTargetsVisible(active.targets, page.targets)) {
      replaceGrid({ ...active, message: RESELECT_MESSAGE });
      return;
    }
    if (Object.values(active.entries).some(entry => entry.conflict)) {
      replaceGrid({ ...active, message: "Review the changed leads before saving." });
      return;
    }
    if (!claimWrite()) return;
    setSaveErrors([]);
    replaceGrid({ ...active, message: undefined });
    let refresh = false;
    try {
      const { saveLeadBatch } = await import("@/lib/actions/leads-batch");
      const result = await saveLeadBatch({ leads: changed.map(entry => ({
        id: entry.snapshot.id,
        expected_updated_at: entry.snapshot.updated_at,
        patch: buildPatch(entry.baseline, entry.values),
      })) });
      if (!result.ok) {
        setSaveErrors(result.errors);
        const entries = { ...active.entries };
        for (const error of result.errors) {
          const entry = entries[error.leadId];
          if (!entry) continue;
          entries[error.leadId] = {
            ...entry,
            errors: { ...entry.errors, [error.field ?? "__lead"]: error.message },
            conflict: error.latest ?? entry.conflict,
            expanded: entry.expanded || !!error.field && !MAIN_GRID_FIELDS.some(field => field === error.field),
          };
        }
        replaceGrid({ ...active, entries, message: undefined });
        const error = result.errors.find(item => entries[item.leadId]);
        if (error?.field) window.requestAnimationFrame(() => document.getElementById(batchFieldDomId(error.leadId, error.field ?? ""))?.focus());
        refresh = result.errors.some(item => item.kind !== "validation");
        return;
      }
      refresh = true;
      if (!deleteSavedGrid(active)) toast.error("The lead changes were saved, but the browser could not remove the stored draft.");
      current.current.selection.clearSelection();
      replaceGrid(null);
      setStored(readDraft());
      toast.success(`Saved ${result.saved.length} lead${result.saved.length === 1 ? "" : "s"}${result.skipped.length ? ` (${result.skipped.length} unchanged)` : ""}.`);
    } catch {
      refresh = true;
      replaceGrid({ ...active, message: "The server did not confirm the save. Your draft is kept. Check the leads before trying again." });
    } finally {
      finishWrite(refresh);
    }
  };

  const closeGrid = useCallback((keepDraft = false) => {
    const active = gridRef.current;
    if (!active) return;
    if (keepDraft && !storeDraft(active, dirtyEntries(active))) {
      replaceGrid({ ...active, storageFailed: true });
      return;
    }
    if (!keepDraft && !active.loading && !deleteSavedGrid(active)) {
      toast.error("The browser could not remove the stored copy of this draft.");
    }
    replaceGrid(null);
    setSaveErrors([]);
    setStored(readDraft());
  }, [readDraft, replaceGrid]);

  const cancelAll = (keepDraft = false) => {
    if (locked.current) return;
    const dirty = dirtyEntries(gridRef.current).length;
    if (dirty && !keepDraft && !window.confirm(`Discard unsaved changes to ${dirty} lead${dirty === 1 ? "" : "s"}?`)) return;
    closeGrid(keepDraft);
  };

  const guardNavigation = useCallback((href: string, options?: LeadNavigationOptions) => {
    if (!options?.filter) window.dispatchEvent(new Event(LEAD_WORKSPACE_NAVIGATION));
    if (sameWorkspacePage(href, options?.from ?? window.location.href)) return true;
    if (locked.current) return false;
    const dirty = dirtyEntries(gridRef.current).length;
    if (dirty && !window.confirm(`Discard unsaved changes to ${dirty} lead${dirty === 1 ? "" : "s"}?`)) return false;
    closeGrid();
    current.current.selection.clearSelection();
    return true;
  }, [closeGrid]);

  const restoreLocation = useCallback((previous: LeadBrowserLocation, index: number | undefined) => {
    returningTo.current = previous.href;
    const delta = index === undefined ? 1 : previous.index - index;
    if (delta) window.history.go(delta);
    else {
      const url = new URL(previous.href);
      router.replace(url.pathname + url.search + url.hash, { scroll: false });
    }
  }, [router]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const { href } = window.location;
      if (returningTo.current === href) {
        returningTo.current = null;
        return;
      }
      const previous = gridRef.current?.location ?? route.current;
      if (!previous || sameWorkspacePage(href, previous.href)) return;
      const index = browserEntryIndex();
      if (guardNavigation(href, { from: previous.href })) {
        route.current = { href, index: index ?? previous.index - 1, length: window.history.length };
        return;
      }
      // Keep Next on the current view until the browser restores its entry.
      event.stopImmediatePropagation();
      restoreLocation(previous, index);
    };
    window.addEventListener("popstate", onPopState, true);
    return () => window.removeEventListener("popstate", onPopState, true);
  }, [guardNavigation, restoreLocation]);

  useEffect(() => {
    const next = browserLocation(route.current);
    if (returningTo.current === next.href) returningTo.current = null;
    if (returningTo.current) return;
    const active = gridRef.current;
    // Also guard a traversal already committed by the router. An open Grid
    // always retains its originating location, independently of route effects.
    if (active && !sameWorkspacePage(next.href, active.location.href)) {
      if (!guardNavigation(next.href, { from: active.location.href })) {
        restoreLocation(active.location, browserEntryIndex());
        return;
      }
    }
    route.current = next;
    const { state } = window.history;
    if (state && state[LEAD_HISTORY_INDEX] !== next.index) window.history.replaceState({ ...state, [LEAD_HISTORY_INDEX]: next.index }, "");
  }, [pathname, searchParams, guardNavigation, restoreLocation]);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      const href = anchor?.getAttribute("href");
      if (!href || anchor?.getAttribute("target") === "_blank") return;
      if (!guardNavigation(href)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [guardNavigation]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyEntries(gridRef.current).length > 0 || locked.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      gridRef.current = null;
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  return <BatchEditContext.Provider value={{
    selection: {
      ...selection,
      cardMode: selection.cardMode || Boolean(grid),
      enterCardMode,
      exitCardMode,
      busy,
      gridActive: Boolean(grid),
      beginWrite,
      finishWrite,
    },
    grid, changedCount: dirtyEntries(grid).length, saving: busy, storedCount: stored?.order.length ?? 0, saveErrors,
    openGrid: () => {
      const saved = readDraft();
      if (saved) {
        setStored(saved);
        toast.error("Recover or discard the stored grid draft before starting another one.");
        return;
      }
      void loadGrid(current.current.selection.selectedTargets);
    },
    recoverGrid: () => {
      const recovery = readDraft();
      if (!recovery) return;
      const byId = new Map(current.current.targets.map(target => [target.id, target]));
      const visible = recovery.order.flatMap(id => byId.get(id) ?? []);
      if (visible.length !== recovery.order.length) {
        toast.error("Some stored leads are no longer on this page. Return to their original results or discard the stored draft.");
        return;
      }
      void loadGrid(visible, recovery);
    },
    discardStored: () => {
      const saved = readDraft();
      if (!saved || !window.confirm("Discard the stored grid draft?")) return;
      try {
        if (saved.key === batchDraftStorageKey(actorId, `page:${scopeKey}`)) window.sessionStorage.removeItem(saved.key);
        else removeLegacyEntries(window.sessionStorage, saved.key, saved.order);
      } catch {
        toast.error("The browser could not discard the stored draft. Try again when browser storage is available.");
        return;
      }
      setStored(readDraft());
    },
    setField,
    setExpanded: (id, expanded) => updateEntry(id, entry => ({ ...entry, expanded })),
    resolveConflict,
    saveAll: () => void saveAll(),
    cancelAll,
    guardNavigation,
  }}>{children}</BatchEditContext.Provider>;
}
