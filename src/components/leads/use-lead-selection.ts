"use client";

import { useCallback, useMemo, useState } from "react";

export type LeadBulkSelectionTarget = {
  id: string;
  /** Exact `leads.updated_at::text`, including Postgres fractional seconds. */
  expected_updated_at: string;
  /** UTC ISO milliseconds, matching the existing Grid Server Action. */
  grid_updated_at?: string;
  name?: string;
  lead_ref?: string;
};

export type LeadBulkSelectionVersions = Record<string, string>;
export type LeadBulkHeaderState = "none" | "some" | "all";

export type LeadBulkSelectionToggle = {
  selection: LeadBulkSelectionVersions;
  anchorId: string | null;
};

export type LeadBulkSelectionLifecycleState = LeadBulkSelectionToggle & {
  emptyEntry: boolean;
  scopeKey: string;
  visibleVersionsKey: string;
  cardLayoutActive: boolean;
};

export type LeadBulkSelectionLifecycleEvent =
  | { type: "sync"; targets: readonly LeadBulkSelectionTarget[]; scopeKey: string; cardLayoutActive: boolean }
  | { type: "enter-card-mode"; targetCount: number }
  | { type: "toggle-lead"; targets: readonly LeadBulkSelectionTarget[]; id: string; shiftKey: boolean }
  | { type: "toggle-visible"; targets: readonly LeadBulkSelectionTarget[] }
  | { type: "clear" }
  | { type: "restore"; restored: readonly LeadBulkSelectionTarget[]; visible: readonly LeadBulkSelectionTarget[] }
  | { type: "deselect"; ids: readonly string[] };

const hasOwn = (selection: LeadBulkSelectionVersions, id: string) => Object.prototype.hasOwnProperty.call(selection, id);

/** Drop departed or refreshed rows without silently recapturing their versions. */
export function pruneLeadSelection(
  selection: LeadBulkSelectionVersions,
  visibleTargets: readonly LeadBulkSelectionTarget[],
): LeadBulkSelectionVersions {
  const visible = new Map(visibleTargets.map(target => [target.id, target.expected_updated_at]));
  let changed = false;
  const next: LeadBulkSelectionVersions = {};
  for (const [id, version] of Object.entries(selection)) {
    if (visible.get(id) === version) next[id] = version;
    else changed = true;
  }
  return changed ? next : selection;
}

export function matchesOpenedLeadSelection(opened: readonly LeadBulkSelectionTarget[], current: readonly LeadBulkSelectionTarget[]): boolean {
  if (!opened.length || opened.length !== current.length) return false;
  const byId = new Map(current.map(target => [target.id, target.expected_updated_at]));
  return byId.size === opened.length && opened.every(target => byId.get(target.id) === target.expected_updated_at && byId.delete(target.id));
}

export function areLeadTargetsVisible(targets: readonly LeadBulkSelectionTarget[], visible: readonly LeadBulkSelectionTarget[]): boolean {
  if (!targets.length) return false;
  const byId = new Map(visible.map(target => [target.id, target.expected_updated_at]));
  return targets.every(target => byId.get(target.id) === target.expected_updated_at);
}

/**
 * Toggle one visible row. A shift-click additively selects the visible range
 * from the anchor row, matching the prototype; existing entries keep the
 * version captured when they were first ticked rather than silently rebasing.
 */
export function toggleLeadSelection(
  selection: LeadBulkSelectionVersions,
  orderedTargets: readonly LeadBulkSelectionTarget[],
  id: string,
  shiftKey: boolean,
  anchorId: string | null,
): LeadBulkSelectionToggle {
  const index = orderedTargets.findIndex(target => target.id === id);
  if (index < 0) return { selection, anchorId };
  const anchorIndex = anchorId ? orderedTargets.findIndex(target => target.id === anchorId) : -1;

  if (shiftKey && anchorIndex >= 0) {
    const [from, to] = anchorIndex < index ? [anchorIndex, index] : [index, anchorIndex];
    const next = { ...selection };
    for (const target of orderedTargets.slice(from, to + 1)) {
      if (!hasOwn(next, target.id)) next[target.id] = target.expected_updated_at;
    }
    return { selection: next, anchorId: id };
  }

  const next = { ...selection };
  if (hasOwn(next, id)) delete next[id];
  else next[id] = orderedTargets[index].expected_updated_at;
  return { selection: next, anchorId: Object.keys(next).length ? id : null };
}

export function leadSelectionHeaderState(
  selection: LeadBulkSelectionVersions,
  visibleIds: readonly string[],
): LeadBulkHeaderState {
  if (!visibleIds.length) return "none";
  const count = visibleIds.filter(id => hasOwn(selection, id)).length;
  return count === 0 ? "none" : count === visibleIds.length ? "all" : "some";
}

/** Select every visible row, preserving versions for rows already selected. */
export function selectVisibleLeads(
  selection: LeadBulkSelectionVersions,
  orderedTargets: readonly LeadBulkSelectionTarget[],
): LeadBulkSelectionVersions {
  const next = { ...selection };
  for (const target of orderedTargets) {
    if (!hasOwn(next, target.id)) next[target.id] = target.expected_updated_at;
  }
  return next;
}

export function deselectLeads(selection: LeadBulkSelectionVersions, ids: readonly string[]): LeadBulkSelectionVersions {
  let changed = false;
  const next = { ...selection };
  for (const id of ids) {
    if (hasOwn(next, id)) {
      delete next[id];
      changed = true;
    }
  }
  return changed ? next : selection;
}

function selectionHasEntries(selection: LeadBulkSelectionVersions) {
  return Object.keys(selection).length > 0;
}

function leadVisibleVersionsKey(targets: readonly LeadBulkSelectionTarget[]) {
  return JSON.stringify(targets.map(target => [target.id, target.expected_updated_at]));
}

export function createLeadSelectionLifecycle(
  targets: readonly LeadBulkSelectionTarget[],
  scopeKey: string,
  cardLayoutActive: boolean,
): LeadBulkSelectionLifecycleState {
  return {
    selection: {},
    anchorId: null,
    emptyEntry: false,
    scopeKey,
    visibleVersionsKey: leadVisibleVersionsKey(targets),
    cardLayoutActive,
  };
}

export function leadCardModeVisible(emptyEntry: boolean, selectedCount: number, gridActive: boolean) {
  return emptyEntry || selectedCount > 0 || gridActive;
}

export function transitionLeadSelection(
  state: LeadBulkSelectionLifecycleState,
  event: LeadBulkSelectionLifecycleEvent,
): LeadBulkSelectionLifecycleState {
  switch (event.type) {
    case "sync": {
      const visibleVersionsKey = leadVisibleVersionsKey(event.targets);
      if (state.scopeKey !== event.scopeKey) return createLeadSelectionLifecycle(event.targets, event.scopeKey, event.cardLayoutActive);

      let next = state;
      if (!event.cardLayoutActive && next.emptyEntry) next = { ...next, emptyEntry: false };
      if (next.visibleVersionsKey !== visibleVersionsKey) {
        const selection = pruneLeadSelection(next.selection, event.targets);
        const empty = !selectionHasEntries(selection);
        const anchorId = !empty && next.anchorId && hasOwn(selection, next.anchorId) ? next.anchorId : null;
        const emptyEntry = next.emptyEntry && empty;
        if (selection !== next.selection || anchorId !== next.anchorId || emptyEntry !== next.emptyEntry) {
          next = { ...next, selection, anchorId, emptyEntry };
        }
      }
      if (next.visibleVersionsKey !== visibleVersionsKey || next.cardLayoutActive !== event.cardLayoutActive) {
        next = { ...next, visibleVersionsKey, cardLayoutActive: event.cardLayoutActive };
      }
      return next;
    }
    case "enter-card-mode": {
      if (!state.cardLayoutActive || event.targetCount < 1 || selectionHasEntries(state.selection) || state.emptyEntry) return state;
      return { ...state, emptyEntry: true };
    }
    case "toggle-lead": {
      const toggled = toggleLeadSelection(state.selection, event.targets, event.id, event.shiftKey, state.anchorId);
      const emptyEntry = state.emptyEntry && !selectionHasEntries(toggled.selection);
      if (toggled.selection === state.selection && toggled.anchorId === state.anchorId && emptyEntry === state.emptyEntry) return state;
      return { ...state, selection: toggled.selection, anchorId: toggled.anchorId, emptyEntry };
    }
    case "toggle-visible": {
      const visibleIds = event.targets.map(target => target.id);
      const selection = leadSelectionHeaderState(state.selection, visibleIds) === "all" ? {} : selectVisibleLeads(state.selection, event.targets);
      const empty = !selectionHasEntries(selection);
      const anchorId = empty ? null : state.anchorId;
      if (selection === state.selection && anchorId === state.anchorId && !state.emptyEntry) return state;
      return { ...state, selection, anchorId, emptyEntry: false };
    }
    case "clear": {
      if (!selectionHasEntries(state.selection) && !state.anchorId && !state.emptyEntry) return state;
      return { ...state, selection: {}, anchorId: null, emptyEntry: false };
    }
    case "restore": {
      const restored = Object.fromEntries(event.restored.map(target => [target.id, target.expected_updated_at] as const));
      return { ...state, selection: pruneLeadSelection(restored, event.visible), anchorId: null, emptyEntry: false };
    }
    case "deselect": {
      const selection = deselectLeads(state.selection, event.ids);
      const empty = !selectionHasEntries(selection);
      const anchorId = empty || (state.anchorId !== null && event.ids.includes(state.anchorId)) ? null : state.anchorId;
      const emptyEntry = state.emptyEntry && empty;
      if (selection === state.selection && anchorId === state.anchorId && emptyEntry === state.emptyEntry) return state;
      return { ...state, selection, anchorId, emptyEntry };
    }
  }
  return state;
}

export type LeadBulkSelectionValue = {
  selectedCount: number;
  headerState: LeadBulkHeaderState;
  allPageSelected: boolean;
  cardMode: boolean;
  selectedTargets: LeadBulkSelectionTarget[];
  isSelected: (id: string) => boolean;
  toggleLead: (id: string, shiftKey?: boolean) => void;
  toggleAll: () => void;
  clearSelection: () => void;
  enterCardMode: () => void;
  exitCardMode: () => void;
  /** Restore only explicitly recovered targets still eligible in this page. */
  restoreSelection: (targets: readonly LeadBulkSelectionTarget[]) => void;
  /** Remove known completed rows after an interrupted request. */
  deselect: (ids: readonly string[]) => void;
};

export function useLeadSelection(
  targets: readonly LeadBulkSelectionTarget[],
  scopeKey: string,
  cardLayoutActive: boolean,
): LeadBulkSelectionValue {
  const [selectionState, setSelectionState] = useState(() => createLeadSelectionLifecycle(targets, scopeKey, cardLayoutActive));
  const syncedSelectionState = transitionLeadSelection(selectionState, { type: "sync", targets, scopeKey, cardLayoutActive });
  if (syncedSelectionState !== selectionState) setSelectionState(syncedSelectionState);
  const { selection } = syncedSelectionState;

  const visibleIds = useMemo(() => targets.map(target => target.id), [targets]);
  const visibleSelection = useMemo(() => pruneLeadSelection(selection, targets), [selection, targets]);
  const headerState = leadSelectionHeaderState(visibleSelection, visibleIds);
  const selectedTargets = useMemo(
    () => targets.flatMap(target => hasOwn(visibleSelection, target.id) ? [{ ...target, expected_updated_at: visibleSelection[target.id] }] : []),
    [targets, visibleSelection],
  );

  const toggleLead = useCallback((id: string, shiftKey = false) => {
    setSelectionState(current => transitionLeadSelection(current, { type: "toggle-lead", targets, id, shiftKey }));
  }, [targets]);

  const toggleAll = useCallback(() => {
    setSelectionState(current => transitionLeadSelection(current, { type: "toggle-visible", targets }));
  }, [targets]);

  const clearSelection = useCallback(() => {
    setSelectionState(current => transitionLeadSelection(current, { type: "clear" }));
  }, []);

  const enterCardMode = useCallback(() => {
    setSelectionState(current => transitionLeadSelection(current, { type: "enter-card-mode", targetCount: targets.length }));
  }, [targets.length]);

  const restoreSelection = useCallback((restored: readonly LeadBulkSelectionTarget[]) => {
    setSelectionState(current => transitionLeadSelection(current, { type: "restore", restored, visible: targets }));
  }, [targets]);

  const deselect = useCallback((ids: readonly string[]) => {
    setSelectionState(current => transitionLeadSelection(current, { type: "deselect", ids }));
  }, []);

  const isSelected = useCallback((id: string) => hasOwn(visibleSelection, id), [visibleSelection]);

  return {
    selectedCount: selectedTargets.length,
    headerState,
    allPageSelected: headerState === "all",
    cardMode: leadCardModeVisible(syncedSelectionState.emptyEntry, selectedTargets.length, false),
    selectedTargets,
    isSelected,
    toggleLead,
    toggleAll,
    clearSelection,
    enterCardMode,
    exitCardMode: clearSelection,
    restoreSelection,
    deselect,
  };
}
