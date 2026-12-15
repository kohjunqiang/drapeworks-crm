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
  return { selection: next, anchorId: id };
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

export type LeadBulkSelectionValue = {
  selectedCount: number;
  headerState: LeadBulkHeaderState;
  allPageSelected: boolean;
  selectedTargets: LeadBulkSelectionTarget[];
  isSelected: (id: string) => boolean;
  toggleLead: (id: string, shiftKey?: boolean) => void;
  toggleAll: () => void;
  clearSelection: () => void;
  /** Restore only explicitly recovered targets still eligible in this page. */
  restoreSelection: (targets: readonly LeadBulkSelectionTarget[]) => void;
  /** Remove known completed rows after an interrupted request. */
  deselect: (ids: readonly string[]) => void;
};

export function useLeadSelection(
  targets: readonly LeadBulkSelectionTarget[],
  scopeKey: string,
): LeadBulkSelectionValue {
  const [selectionState, setSelectionState] = useState<LeadBulkSelectionToggle>({ selection: {}, anchorId: null });
  const { selection } = selectionState;
  const visibleVersionsKey = JSON.stringify(targets.map(target => [target.id, target.expected_updated_at]));

  const [appliedScopeKey, setAppliedScopeKey] = useState(scopeKey);
  if (appliedScopeKey !== scopeKey) {
    setAppliedScopeKey(scopeKey);
    setSelectionState({ selection: {}, anchorId: null });
  }

  const [appliedVisibleVersionsKey, setAppliedVisibleVersionsKey] = useState(visibleVersionsKey);
  if (appliedVisibleVersionsKey !== visibleVersionsKey) {
    setAppliedVisibleVersionsKey(visibleVersionsKey);
    setSelectionState(current => {
      const selection = pruneLeadSelection(current.selection, targets);
      const anchorId = current.anchorId && hasOwn(selection, current.anchorId) ? current.anchorId : null;
      return selection === current.selection && anchorId === current.anchorId ? current : { selection, anchorId };
    });
  }

  const visibleIds = useMemo(() => targets.map(target => target.id), [targets]);
  const visibleSelection = useMemo(() => pruneLeadSelection(selection, targets), [selection, targets]);
  const headerState = leadSelectionHeaderState(visibleSelection, visibleIds);
  const selectedTargets = useMemo(
    () => targets.flatMap(target => hasOwn(visibleSelection, target.id) ? [{ ...target, expected_updated_at: visibleSelection[target.id] }] : []),
    [targets, visibleSelection],
  );

  const toggleLead = useCallback((id: string, shiftKey = false) => {
    setSelectionState(current => toggleLeadSelection(current.selection, targets, id, shiftKey, current.anchorId));
  }, [targets]);

  const toggleAll = useCallback(() => {
    setSelectionState(current => ({
      ...current,
      selection: leadSelectionHeaderState(current.selection, visibleIds) === "all" ? {} : selectVisibleLeads(current.selection, targets),
    }));
  }, [targets, visibleIds]);

  const clearSelection = useCallback(() => {
    setSelectionState({ selection: {}, anchorId: null });
  }, []);

  const restoreSelection = useCallback((restored: readonly LeadBulkSelectionTarget[]) => {
    const selection = Object.fromEntries(restored.map(target => [target.id, target.expected_updated_at]));
    setSelectionState({ selection: pruneLeadSelection(selection, targets), anchorId: null });
  }, [targets]);

  const deselect = useCallback((ids: readonly string[]) => {
    setSelectionState(current => ({
      selection: deselectLeads(current.selection, ids),
      anchorId: current.anchorId && ids.includes(current.anchorId) ? null : current.anchorId,
    }));
  }, []);

  const isSelected = useCallback((id: string) => hasOwn(visibleSelection, id), [visibleSelection]);

  return {
    selectedCount: selectedTargets.length,
    headerState,
    allPageSelected: headerState === "all",
    selectedTargets,
    isSelected,
    toggleLead,
    toggleAll,
    clearSelection,
    restoreSelection,
    deselect,
  };
}
