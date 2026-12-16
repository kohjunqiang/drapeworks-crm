import { describe, expect, it } from "vitest";

import {
  areLeadTargetsVisible,
  createLeadSelectionLifecycle,
  deselectLeads,
  leadCardModeVisible,
  leadSelectionHeaderState,
  matchesOpenedLeadSelection,
  pruneLeadSelection,
  selectVisibleLeads,
  toggleLeadSelection,
  transitionLeadSelection,
  type LeadBulkSelectionLifecycleState,
  type LeadBulkSelectionTarget,
} from "@/components/leads/use-lead-selection";
import { nextActionQuickDates, strictlyNextMonday } from "@/components/leads/date-popover";

const version = (suffix: string) => `2026-12-15 10:00:00.${suffix}+08`;
const target = (id: string, suffix = "123456"): LeadBulkSelectionTarget => ({ id, expected_updated_at: version(suffix) });
const ids = ["a", "b", "c", "d", "e"];
const targets = (suffix = "123456") => ids.map(id => target(id, suffix));

describe("toggleLeadSelection", () => {
  it("captures the exact updated_at::text version when a row is ticked", () => {
    const result = toggleLeadSelection({}, targets(), "b", false, null);
    expect(result.selection).toEqual({ b: version("123456") });
    expect(result.anchorId).toBe("b");
  });

  it("plain-clicking a ticked row removes it without disturbing other rows", () => {
    const first = toggleLeadSelection({}, targets(), "b", false, null);
    const second = toggleLeadSelection(first.selection, targets(), "d", false, first.anchorId);
    const third = toggleLeadSelection(second.selection, targets(), "b", false, second.anchorId);
    expect(third.selection).toEqual({ d: version("123456") });
  });

  it("shift-click additively selects the forward visible range", () => {
    const first = toggleLeadSelection({}, targets(), "b", false, null);
    const ranged = toggleLeadSelection(first.selection, targets(), "d", true, first.anchorId);
    expect(Object.keys(ranged.selection)).toEqual(["b", "c", "d"]);
    expect(ranged.anchorId).toBe("d");
  });

  it("shift-click additively selects a reverse visible range", () => {
    const first = toggleLeadSelection({}, targets(), "d", false, null);
    const ranged = toggleLeadSelection(first.selection, targets(), "b", true, first.anchorId);
    expect(ranged.selection).toEqual({
      b: version("123456"),
      c: version("123456"),
      d: version("123456"),
    });
    expect(ranged.selection.b).toBe(version("123456"));
    expect(ranged.selection.c).toBe(version("123456"));
    expect(ranged.selection.d).toBe(version("123456"));
  });

  it("does not use a stale or missing anchor for a range", () => {
    const result = toggleLeadSelection({}, targets(), "c", true, "not-visible");
    expect(result.selection).toEqual({ c: version("123456") });
    expect(result.anchorId).toBe("c");
  });

  it("never silently rebases an already captured version inside a later range", () => {
    const first = toggleLeadSelection({}, targets("111111"), "b", false, null);
    expect(first.selection.b).toBe(version("111111"));
    const refreshedRows = targets("999999");
    const ranged = toggleLeadSelection(first.selection, refreshedRows, "d", true, first.anchorId);
    expect(ranged.selection.b).toBe(version("111111"));
    expect(ranged.selection.c).toBe(version("999999"));
    expect(ranged.selection.d).toBe(version("999999"));
  });
});

describe("page selection helpers", () => {
  it("reports none, some and all for the tri-state header checkbox", () => {
    expect(leadSelectionHeaderState({}, ids)).toBe("none");
    expect(leadSelectionHeaderState({ a: version("1") }, ids)).toBe("some");
    expect(leadSelectionHeaderState(selectVisibleLeads({}, targets()), ids)).toBe("all");
    expect(leadSelectionHeaderState({}, [])).toBe("none");
  });

  it("selecting the page preserves versions for rows already selected", () => {
    const selected = selectVisibleLeads({ a: version("111111") }, targets("999999"));
    expect(selected.a).toBe(version("111111"));
    expect(selected.b).toBe(version("999999"));
  });

  it("prunes hidden rows without rewriting visible row versions", () => {
    const pruned = pruneLeadSelection({ a: version("111111"), z: version("222222") }, [target("a", "111111"), target("b", "999999")]);
    expect(pruned).toEqual({ a: version("111111") });
  });

  it("keeps Cheryl selected after Marcus leaves Overdue, and never reselects him when he returns", () => {
    const marcus = target("marcus"), cheryl = target("cheryl");
    const selected = selectVisibleLeads({}, [marcus, cheryl]);
    const afterReschedule = pruneLeadSelection(selected, [cheryl]);
    expect(afterReschedule).toEqual({ cheryl: version("123456") });
    expect(pruneLeadSelection(afterReschedule, [marcus, cheryl])).toEqual(afterReschedule);
    expect(pruneLeadSelection(selectVisibleLeads({}, [marcus]), [cheryl])).toEqual({});
  });

  it("drops a selected lead whose exact timestamp changes even within the same millisecond", () => {
    const selected = selectVisibleLeads({}, [target("a", "123456"), target("b")]);
    expect(pruneLeadSelection(selected, [target("a", "123459"), target("b")])).toEqual({ b: version("123456") });
  });

  it("rejects an opened operation if the selection changes size, ids or version", () => {
    const opened = [target("a"), target("b")];
    expect(matchesOpenedLeadSelection(opened, [target("b"), target("a")])).toBe(true);
    expect(matchesOpenedLeadSelection(opened, [target("b")])).toBe(false);
    expect(matchesOpenedLeadSelection(opened, [target("c"), target("a")])).toBe(false);
    expect(matchesOpenedLeadSelection(opened, [target("b", "123457"), target("a")])).toBe(false);
    expect(areLeadTargetsVisible(opened, [target("a"), target("b"), target("c")])).toBe(true);
    expect(areLeadTargetsVisible(opened, [target("b"), target("c")])).toBe(false);
  });

  it("deselects only completed rows and retains skipped rows", () => {
    const selected = selectVisibleLeads({}, targets());
    const remaining = deselectLeads(selected, ["a", "c"]);
    expect(remaining).toEqual({
      b: version("123456"),
      d: version("123456"),
      e: version("123456"),
    });
  });
});

describe("card selection lifecycle", () => {
  const rows = () => targets();
  const start = (scopeKey = "scope", cardLayoutActive = true) => createLeadSelectionLifecycle(rows(), scopeKey, cardLayoutActive);
  const enter = (state = start()) => transitionLeadSelection(state, { type: "enter-card-mode", targetCount: rows().length });
  const toggle = (state: LeadBulkSelectionLifecycleState, id: string, shiftKey = false) => transitionLeadSelection(state, {
    type: "toggle-lead", targets: rows(), id, shiftKey,
  });
  const sync = (
    state: LeadBulkSelectionLifecycleState,
    visibleTargets: LeadBulkSelectionTarget[] = rows(),
    scopeKey = "scope",
    cardLayoutActive = true,
  ) => transitionLeadSelection(state, { type: "sync", targets: visibleTargets, scopeKey, cardLayoutActive });

  it("starts explicit entry empty and derives visibility from entry, selection and Grid", () => {
    const initial = start();
    expect(leadCardModeVisible(initial.emptyEntry, 0, false)).toBe(false);

    const entered = enter(initial);
    expect(entered).toMatchObject({ selection: {}, anchorId: null, emptyEntry: true });
    expect(leadCardModeVisible(entered.emptyEntry, 0, false)).toBe(true);

    const selected = toggle(entered, "a");
    expect(leadCardModeVisible(selected.emptyEntry, 1, false)).toBe(true);
    expect(leadCardModeVisible(false, 0, true)).toBe(true);
  });

  it("consumes the transient empty entry on the first selection", () => {
    const selected = toggle(enter(), "a");
    expect(selected.selection).toEqual({ a: version("123456") });
    expect(selected.anchorId).toBe("a");
    expect(selected.emptyEntry).toBe(false);
  });

  it("returns to browse and resets the range anchor when the last selected lead is unchecked", () => {
    const selected = toggle(enter(), "a");
    const removed = toggle(selected, "a");
    expect(removed).toMatchObject({ selection: {}, anchorId: null, emptyEntry: false });
    expect(leadCardModeVisible(removed.emptyEntry, 0, false)).toBe(false);
  });

  it("unchecking the page exits and resets the anchor when it removes the last leads", () => {
    const selected = toggle(enter(), "b");
    const page = transitionLeadSelection(selected, { type: "toggle-visible", targets: rows() });
    expect(page.selection).toEqual(Object.fromEntries(ids.map(id => [id, version("123456")])));
    expect(page.anchorId).toBe("b");

    const cleared = transitionLeadSelection(page, { type: "toggle-visible", targets: rows() });
    expect(cleared).toMatchObject({ selection: {}, anchorId: null, emptyEntry: false });
    expect(leadCardModeVisible(cleared.emptyEntry, 0, false)).toBe(false);
  });

  it("Clear resets membership, the range anchor and explicit empty entry", () => {
    const withTwo = toggle(toggle(enter(), "a"), "b");
    const cleared = transitionLeadSelection(withTwo, { type: "clear" });
    expect(cleared).toMatchObject({ selection: {}, anchorId: null, emptyEntry: false });
    expect(leadCardModeVisible(cleared.emptyEntry, 0, false)).toBe(false);
  });

  it("scope changes reset membership, anchor and empty entry", () => {
    const selected = toggle(toggle(enter(), "a"), "b");
    const reset = sync(selected, rows(), "other-scope", true);
    expect(reset).toMatchObject({ selection: {}, anchorId: null, emptyEntry: false, scopeKey: "other-scope" });
    expect(leadCardModeVisible(reset.emptyEntry, 0, false)).toBe(false);
  });

  it("drops only empty card mode on desktop and preserves selection across the breakpoint", () => {
    const emptyOnDesktop = sync(enter(), rows(), "scope", false);
    expect(emptyOnDesktop).toMatchObject({ selection: {}, emptyEntry: false });

    const selected = toggle(enter(), "a");
    const desktop = sync(selected, rows(), "scope", false);
    expect(desktop.selection).toEqual({ a: version("123456") });
    expect(desktop.emptyEntry).toBe(false);

    const cardsAgain = sync(desktop, rows(), "scope", true);
    expect(cardsAgain.selection).toEqual({ a: version("123456") });
    expect(leadCardModeVisible(cardsAgain.emptyEntry, 1, false)).toBe(true);
  });

  it("keeps surviving partial results visible and exits after the last completed target is deselected", () => {
    const withTwo = toggle(toggle(enter(), "a"), "b");
    const remaining = transitionLeadSelection(withTwo, { type: "deselect", ids: ["a"] });
    expect(remaining.selection).toEqual({ b: version("123456") });
    expect(leadCardModeVisible(remaining.emptyEntry, 1, false)).toBe(true);

    const empty = transitionLeadSelection(remaining, { type: "deselect", ids: ["b"] });
    expect(empty).toMatchObject({ selection: {}, anchorId: null, emptyEntry: false });
    expect(leadCardModeVisible(empty.emptyEntry, 0, false)).toBe(false);
  });

  it("refresh pruning keeps survivors selected and exits when the last target departs", () => {
    const withTwo = toggle(toggle(enter(), "a"), "b");
    const refreshed = sync(withTwo, [target("b")], "scope", true);
    expect(refreshed.selection).toEqual({ b: version("123456") });
    expect(leadCardModeVisible(refreshed.emptyEntry, 1, false)).toBe(true);

    const departed = sync(refreshed, [], "scope", true);
    expect(departed).toMatchObject({ selection: {}, anchorId: null, emptyEntry: false });
    expect(leadCardModeVisible(departed.emptyEntry, 0, false)).toBe(false);
  });

  it("restores only visible recovered targets with exact versions and no empty entry", () => {
    const recovered = transitionLeadSelection(enter(), {
      type: "restore",
      restored: [target("a", "111111"), target("missing", "222222")],
      visible: [target("a", "111111")],
    });
    expect(recovered).toMatchObject({
      selection: { a: version("111111") },
      anchorId: null,
      emptyEntry: false,
    });
    expect(leadCardModeVisible(recovered.emptyEntry, 1, true)).toBe(true);
  });

  it("does not enter empty mode on desktop or for empty results", () => {
    const desktop = start("scope", false);
    expect(enter(desktop)).toBe(desktop);
    const emptyResults = start();
    expect(transitionLeadSelection(emptyResults, { type: "enter-card-mode", targetCount: 0 })).toBe(emptyResults);
  });
});

describe("next action quick dates", () => {
  it("uses strictly the next Monday from a Sunday", () => {
    expect(strictlyNextMonday("2026-12-13")).toBe("2026-12-14");
  });

  it("uses the following Monday when today is already Monday", () => {
    expect(strictlyNextMonday("2026-12-14")).toBe("2026-12-21");
  });

  it("uses the coming Monday midweek", () => {
    expect(strictlyNextMonday("2026-12-16")).toBe("2026-12-21");
  });

  it("crosses month and year boundaries correctly", () => {
    expect(strictlyNextMonday("2026-12-28")).toBe("2027-01-04");
    expect(nextActionQuickDates("2026-12-30")[0].value).toBe("2026-12-31");
    expect(nextActionQuickDates("2026-12-30")[1].value).toBe("2027-01-02");
  });

  it("builds tomorrow, in-three-days and next-Monday options in order", () => {
    expect(nextActionQuickDates("2026-12-15")).toEqual([
      { key: "tomorrow", label: "Tomorrow", value: "2026-12-16" },
      { key: "3days", label: "In 3 days", value: "2026-12-18" },
      { key: "nextmon", label: "Next Monday", value: "2026-12-21" },
    ]);
  });
});
