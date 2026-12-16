# Leads Phase 3 · Select leads on phones and tablets

**Approved · 16 December 2026 · [Phase 3 interactive prototype](../prototype/leads-phase-3.html)**
Baseline [Phase 2](2026-12-15-leads-phase-2-plan.md) at `32194dd` · [Approved Phase 2 prototype](../prototype/leads-phase-2.html) · Leads UX review of 13 December, sections 4–9

## Decision

Give consultants the full card width for reading customer names and logging calls. Below 1100 px, replace the always-visible **Select page** checkbox with **Select** beside Sort. This adds one tap to begin a bulk operation. Keep that trade-off only if someone using the mockup can find bulk actions without coaching and reach Log as quickly as today.

| Review item | Decision against the shipped screen |
| --- | --- |
| 11–14 and Grid | Retain compact metrics, nine columns, sortable headers, Next step, visible Log, row menu and Edit as grid. Secondary fields stay in Details. Defer column preferences until there is evidence of repeated use. |
| 15–16 | Keep compact cards and add explicit Select mode. Keep Stage, Next date and Edit as grid on the existing toolbar. The later bulk decisions supersede the original Owner and Archive suggestions. |
| 17 | Defer swipe and long-press. Log and date changes already have visible controls. A scrolling gesture must never write a lead. |
| Section 6 cleanup | Remove only the unused WorkView component. Keep Team queue, My queue, Analytics and the legacy redirect. |

No new persisted preferences, server actions, schema, permissions, activity logging, bulk remarks or changes to queue rules. Keep the existing closure reasons, live-quote restrictions, order flow for Won and per-lead version checks.

## Interaction contract

| Event | Visible result |
| --- | --- |
| Browse cards | **Select** and Sort above results. Zero card checkboxes or fixed action bars. Empty results and Analytics have no Select button. Keep the name, Log, menu, editable fields, quote notices, past-customer link and Details working independently. |
| Press Select | Focus stays on the control, now **Cancel**. Reveal **Select page** and one labelled checkbox per card. Start empty. Wrap the controls before crowding Sort. No toolbar yet. |
| Check a lead | Highlight that card. Show the existing count, Clear, Stage, Next date and Edit as grid. Select page reflects none, some or all of this page. Only checkboxes change membership. |
| Cancel or Clear | Clear membership and range anchor, exit mode and focus Select. Never submit a change. Escape dismisses the innermost popover first. Disable exits while saving or in Grid. |
| Edit as grid | Freeze the same selected IDs and versions. Grid Cancel keeps eligible selections. Successful save returns to browse. Preserve dirty navigation, explicit draft recovery and storage errors. Recovered targets must be visible. |
| Refresh or save | Keep eligible failed or skipped targets visible with existing reasons. Drop departed targets. After the last target disappears, is unchecked or succeeds, return to browse. Undo never restores selection. Preserve conflict checks and result notices. |
| Change scope | Changing queue, search, filters, sort, page or page size resets selection and empty mode. Back must respect the dirty Grid guard. Never carry membership to another user. |
| Resize | At 1100 px and above keep the desktop checkbox, header and Shift range. Preserve selected IDs across the breakpoint. Returning to cards with selection must reveal it. Drop an empty card mode on leaving cards. |

Use one transient flag for explicitly entering with zero leads, scoped to the current list. Consume it on the first selection. Derive the rest from the existing selection and Grid state. Both layouts mount together. Hide only card controls and keep the hidden layout out of the tab order. If a focused control disappears, focus its visible equivalent or the results heading when empty. Never steal focus from an active editor or dialog.

## Acceptance and release

- Before coding, review an interactive HTML version against the approved baseline with long names, quote warnings and expanded Details. At 375 × 667 the first eligible Log and search stay visible. Compare browse, empty selection, two selected and partial failure. Reject duplicate checkboxes, clipped content or obscured focus. Keep the Phase 2 prototype intact.
- Check 375, 760, 761, 1024, 1099, 1100 and 1366 px. Exercise touch, keyboard and screen reader labels, mixed Select page state, 44 px touch targets for new controls and toolbar clearance. Test resize both ways with two targets and with none.
- Use isolated fixtures as admin and consultant. Confirm a restricted role still cannot enter. In Overdue select two, move one out inline and check that only the survivor reaches Grid. Repeat with one lead. Test stale data in a second session, mixed quote refusals, Undo, blocked draft storage, recovery and Back.
- Confirm Select, Cancel and resize produce zero writes. Save a permitted Next date in the real UI, reload and verify only intended IDs changed. Verify Grid save after reload and Log creates exactly one contact. No production test writes.
- Require focused tests, TypeScript, lint, production build and independent engineering, UX and product review. If discoverability or safety regresses, retain the Phase 2 card controls. Keep cleanup independently reversible. No release is included in this plan.

## Numbered Devin runs

Paths below are relative to `src/components/leads/` unless specified. Estimates exclude review and deployment. Recheck line anchors against the implementation baseline.

### 1. Selection lifecycle · 15–20 minutes

**Depends on** mockup acceptance and confirmation of isolated fixtures and roles. **First deliverable** failing transition tests for explicit entry, first selection and last removal.

Limit edits to `batch-edit-context.tsx:251,305–352,448–488,570`, `batch-edit-context.test.tsx`, `use-lead-selection.ts:116–157` and `use-lead-selection.test.ts`. Reuse the scope supplied by `src/app/(app)/leads/page.tsx:247,264`. Expose card mode and safe enter/exit through the existing provider. No second ID set. Cover scope reset, recovery, pending writes, partial results and desktop transitions. Exit with selection and Grid tests green.

### 2. Card controls and focus · 25–35 minutes

**Depends on** run 1. **First deliverable** working 375 px browse → Select → check two → Cancel path with a keyboard test.

Limit edits to `src/app/(app)/leads/page.tsx:283–301,323`, `bulk-selection.tsx:8–65`, `batch-lead-card.tsx:38–64`, `workspace-views.tsx:55–66`, `bulk-bar.tsx:95–108,144–145,170–202`, `bulk-selection.test.tsx` and `queue-quote-expiry.test.tsx`. Wire the existing controls, preserve desktop and result toasts, then exercise the viewport and persistence checks above. Exit with screenshots and before/after IDs from safe fixtures.

### 3. Retire the unused queue component · 5–10 minutes

**Depends on** run 2 for final integrated verification. **First deliverable** repeat the import and route search. At baseline the only source match for `WorkView` or `work-view` is `work-view.tsx:25`.

Delete only `work-view.tsx` if still unreachable. If a consumer appears, retain the file and report it. Verify `src/app/(app)/queue/page.tsx:4` still redirects to `/leads?view=work`, the active query at `src/app/(app)/leads/page.tsx:134,166` renders Team queue, and bare Leads opens My queue. Finish the integrated release checks above and report any gaps.
