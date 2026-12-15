# Leads Phase 2 · Work one lead from the list

**Approved design · 15 December 2026 · Implementation plan**

[Approved interactive HTML](../prototype/leads-phase-2.html) · Based on the Leads UX review of 13 December 2026

The approved revision supersedes the original phase split for layout, selection and Grid. Use the existing CRM shell, permissions, real users and Singapore dates. Omit the demo menu, role switcher, sample data and offline previews. Keep Analytics, full lead detail and editing, quote recovery, past customer badges, inline Remark, sorting, pagination and real version-checked bulk Undo. Swipe, custom saved views, calendar changes and legacy WorkView removal remain out of scope.

## Approved screen and selection contract

- Show My queue with a Team queue link, the other presets and separate Analytics. Put search and quick filters before a compact metrics line. Use a view picker and expandable metrics on phones. Hide redundant implicit Owner Me on My queue. Show all additional active constraints.
- Desktop has nine columns including the selection control, Customer, Stage, Next step, Outcome, Owner, Priority, Remark and Actions. Combine action, editable date and due badge. Use sortable headers, a single sort control on cards and keep initiation sorting accessible. Leave Log visible for open leads. Use a row menu for details, Edit and permitted Archive. Preserve all previously available information through details.
- Below 1100 px use compact cards, one column at 760 px and below. Keep Log beside the name, Stage, Owner and Next step visible. Details & corrections expands secondary fields and Remark. At 375 × 667 search and the first actionable Log must be visible without scrolling. Test 1024, 1280 and 1366 px with long labels and visible controls.
- One checkbox per lead. One page-scoped selection drives highlights, Shift range, select page and the contextual toolbar. Hide it at zero. Stage and Next date apply one change. Edit as grid (N) opens individual drafts for exactly those same leads. No independent Grid checkbox, idle bar or duplicate sort row.
- Freeze selection during Grid. Cancel retains eligible selection, successful save clears it. Preserve failed drafts, conflicts and dirty navigation protection including Back. Offer explicit recovery for stored drafts. Never silently include an old or off-page draft. Filter and page changes reset scope. Refresh and Undo must drop departed or stale targets, never auto-reselect. Compare IDs and versions with the opened operation before dispatch. Stop on mismatch and explain how to reselect.
- Regression gate from the original mockup audit. Select Marcus and Cheryl in Overdue, then reschedule Marcus inline. Only Cheryl remains highlighted and eligible for bulk and Grid. Repeat with Marcus alone. The bar must disappear. Repeat with equivalent isolated fixtures in the CRM.

A consultant opens their own queue, finds a customer, records a call and schedules the next follow-up without opening Edit. The common path is **Log → No Response → +2d**. Choosing the date commits one contact. Correcting a field alone records zero contacts.

## Five-minute prototype walkthrough

Open the HTML directly in a browser. Use **Prototype → Guided scenarios** or explore freely. The demo uses fictional records and a fixed Singapore date of 15 December 2026. Its URL fragment represents list filters. The CRM will use query parameters. Reloading or choosing **Reset demo** restores the sample records. Orders, Products and New Lead are contextual previews.

| Try this | What to check |
|---|---|
| In My queue, use Marcus Wee’s Log → No Response → +2d | His follow-up becomes 17 December. Check the timeline, summary and Remark. Repeat with an optional note entered before the last click. |
| Open Overdue, filter Stage and Product, search, then remove a chip and use Back | The rows, chips and highlighted view agree. Search keeps focus. |
| Find Ravi Menon in Unassigned and assign him to Sarah Lim | He leaves Unassigned. Locate him in Sarah’s My queue. |
| Open Needs closing and inspect Joanne Teo | A decline still needs a stage decision. Benjamin Lee’s confirmation belongs in deposit follow-up. |
| Find Hafiz Rahman in All and attempt Lost | A live quote explains the refusal. Compare Sarah (admin), Daniel (quote owner) and Priya (another consultant) via the avatar. |

## Queue contract

Each tab opens a clean URL preset. A bare `/leads` and the main Leads link land on My queue. Preserve explicit team links, including the old queue redirect. Shared links with `owner=me` resolve against the viewer’s session. Use existing URL encoding for spaces.

| Tab | Query on /leads | Membership |
|---|---|---|
| My queue | `?view=work&owner=me` | Active leads assigned to the viewer |
| Overdue | `?view=work&due=Overdue` | Team, derived Overdue |
| Due today | `?view=work&due=Due+Today` | Team, derived Due Today, including qualifying undated replies and quotations |
| Unassigned | `?view=work&owner=unassigned` | Team, both assignment IDs null |
| Needs closing | `?view=work&due=Closed` | Active stage with derived Closed, e.g. Customer Declined |
| All | `?view=all` | All live leads, including Won, Lost and Not Qualified |

- Active means every stage except Won, Lost and Not Qualified. Keep Unresponsive visible. Exclude archived and merged records everywhere. Calculate due in Singapore before counting, sorting and paging. Customer Confirmed still calls for a deposit. Never auto-close a lead.
- Use the displayed assignment, `assigned_consultant_id` falling back to `owner_id`. The engine’s presales routing serves another purpose. Allow filtering historical assignees. Only active consultants and admins can receive assignments.
- Keep Analytics separate, including period links. Preserve `view=all&created=…`, existing filter-only deep links, sort, page size and legacy `needs_owner=1`. Normalize that alias on edits so a hidden constraint cannot contradict Owner.
- Selecting a preset resets additional filters and page. Derive scope from the URL. Show combined filters without a misleading active tab. Clear work filters to the team queue, clear All to All. Provide empty-state recovery.

## Interaction decisions

**Find a lead.** Owner, Stage (multi-select), Due and Product apply immediately. OR within Stage, AND across fields. Keep all other criteria in More filters with explicit Apply and Cancel. Render every additional active filter, including free text and advanced bounds, as removable chips. Remove the Search button and collapsed summary. Search name, mobile, development or reference after 300 ms of inactivity. Keep focus and caret. Merge pending text with quick changes and cancel stale timers on navigation, clear and Back. Use history entries for discrete actions and replace within a typing burst. Reset page and selection on scope changes. Preserve dirty Grid navigation guards and the current query if cancelled.

**Correct one value.** Show keyboard-operable Stage, Outcome, Next date and Owner in the rendered table and detailed cards, including empty values. Picking an open stage, outcome or owner saves immediately. Confirm standalone date edits and closures. Only quick Log commits a date shortcut on the spot. Explain that Outcome corrects the field only. Require a Lost or Not Qualified reason, preserve nonempty Remark, and clear the next date on closure. Keep Won and closed-lead lifecycle changes in their existing individual flows. A quote may allow Collect Deposit while blocking Lost. Explain a refusal with the quote reference and the existing Open and authorized Decline actions. Never auto-decline or silently retry.

**Log contact.** Show the current date, three common outcomes, an optional timeline note and date choices. Clearly state that choosing the follow-up saves. No extra Save after +2d. A custom date needs confirmation. Keep date must retain even a null date. Route complex interactions to the full form. No contact on open, cancel or Escape. Never offer a cosmetic Undo for a real interaction.

| Log choice | Server-derived direction and type |
|---|---|
| No Response | Outbound · Follow-Up |
| Customer Replied | Inbound · Customer Message |
| Awaiting Customer | Outbound · Reply |

**Stay oriented.** Disable conflicting writes while pending, including overlapping Grid, Remark and bulk actions. On success refresh derived values, counts, sort, page bounds and selection against fresh row versions. Keep feedback outside the disappearing row. Name the lead, explain why it left the current filter and link to the lead. Return focus to the trigger or a stable results heading. On rejection keep the draft and explain recovery. On stale data reload before reapplying. On an unknown Log result check the timeline before retrying.

## Implementation handoffs for Devin

Higher risk due to assignment, selection, stage and interaction writes. Seven handoffs total **6 h 10 min** of estimated implementation effort excluding independent review and QA. Use one writer per cluster. Independent server work may proceed alongside workspace changes. Do not publish a partial implementation.

Paths below are relative to `src/`. **Page** means `app/(app)/leads/page.tsx`. **UI** means `components/leads/`. Tests sit beside their subjects. Keep one writer per cluster and split a run if it grows past roughly four tasks or twelve files.

| Run | Scope | Allowed file cluster | Depends on | Estimate | First deliverable |
|---|---|---|---|---|---|
| 1 | URL presets, assignment resolution, page query and navigation | Page, UI `workspace-views.tsx`, `components/nav/links.ts`, `lib/leads/workspace-filters.ts` and its test | Phase 1 | 35 min | Preset parser and round-trip tests in workspace-filters |
| 2 | Instant toolbar, chips, search and guarded navigation | Page, UI `filter-toolbar.tsx` and test, `batch-edit-context.tsx`, `lib/leads/workspace-filters.ts` and test | 1 | 45 min | Toolbar with a single URL update path and debounce test |
| 3 | Shared page selection, Grid entry, draft recovery and toolbar | Page, UI `use-lead-selection.ts` and test, `bulk-selection.tsx`, `bulk-bar.tsx`, `batch-edit-context.tsx` and test, `batch-edit-toolbar.tsx`, `batch-edit-fields.tsx`, `editable-lead-row.tsx`, `batch-lead-card.tsx`, optional Grid dialog | 2 | 85 min | Selection tests for departures and changed versions |
| 4 | Strict one-field writes, reuse stage rules, return typed results | `lib/validation/lead-cell.ts`, `lib/actions/lead-cell.ts` and test, `lib/actions/leads-batch.ts` and test if extracting shared logic, `lib/actions/lead-write.ts`, `lib/validation/lead-batch.ts` | Phase 1 | 50 min | Discriminated cell schema and result contract |
| 5 | Compact workspace, inline controls, quote recovery and refresh | Page, UI `lead-cell.tsx` and test, `lead-row-feedback.tsx`, `editable-lead-row.tsx`, `batch-lead-card.tsx`, `priority.tsx`, `workspace-views.tsx`, `bulk-result-toast.tsx`, `bulk-selection.tsx`, `remark-cell.tsx`, `bulk-bar.tsx` | 3, 4 | 80 min | Accessible cell trigger and recovery test |
| 6 | Quick Log schema, atomic interaction and duplicate protection | `lib/validation/lead-log.ts`, `lib/actions/lead-log.ts` and test, `lib/actions/lead-write.ts` | 4 | 35 min | Strict Log schema with explicit keep or set date |
| 7 | Log popover, optional note, table and card integration | UI `log-popover.tsx` and test, `editable-lead-row.tsx`, `batch-lead-card.tsx`, `lead-row-feedback.tsx`, Page and `app/(app)/leads/[leadId]/page.tsx` | 5, 6 | 40 min | Working three-click popover and one-dispatch test |

### Run exits

1. **Resolve the list.** Test each URL, explicit team work, a second viewer, owner fallback and unassigned, inactive profiles, Unresponsive, declined vs confirmed, Singapore midnight, missing dates and All with created ID. Count filtered rows before slicing. Sort and page links must carry resolved My queue even after leaving the bare URL.
2. **Find without losing work.** Remove the query-keyed toolbar remount. Exercise rapid typing, 299/300 ms, text plus Stage before the timer, stale responses, Back/Forward, clear to zero filters, advanced Cancel, paging and dirty Grid cancel/continue. Verify no stale selection can write to an old page.
3. **Select safely.** Load the selected page in one batch. Reject incomplete or late loads, guard restored drafts by actor and scope, verify visible targets before save and keep failures recoverable. Test the selection contract above including mouse, keyboard, touch and mixed quote outcomes. Cancel a dirty browser Back and verify URL, selection and draft remain unchanged. Preserve the existing Grid timestamp format independently of exact bulk versions.
4. **Write one field.** Authenticate consultant/admin, strictly validate a single ID, exact text version and one operation. Authorize the live row under lock in the transaction. Reject archived, merged, stale and closed targets. Reuse Phase 1 stage planning, reason validation, stage event, quote guard and P18BG mapping. Test both Won directions, permitted and refused quote moves and concurrent quote changes. Store dates as calendar dates, read as `::text`. Owner writes both assignment IDs after checking the active role. Outcome changes only the stored outcome and relevant recommendation dismissal state. No fabricated contact, unrelated clearing or writes to derived fields. Test invalid and unchanged inputs. Return safe structured results.
5. **Edit in place.** Test all four fields on actual table and card paths. Cover a blank Owner, reassigning out of My queue, date leaving Overdue, a last row leaving a page, quote refusal and decline permissions. Verify bottom-row feedback stays visible and clears on scope change. Verify success feedback survives refresh, the next edit uses the fresh version and dirty Grid and bulk saves cannot collide.
6. **Record one interaction.** Repeat Run 4 access and version checks. Use a narrow transaction. Derive actor, direction, type and occurrence time server-side. Update outcome and the chosen date policy, reset dismissals only when appropriate and insert exactly one interaction with optional note. Preserve Remark, summary, assignment, stage and closure data. Let existing triggers refresh counters. Read the final version after the insert. A second submission with the original version must fail. Test rollback on insert failure, simultaneous duplicates, keep-null, inbound reply, unchanged outcome with a real new contact and denied ops. No migration anticipated.
7. **Complete the loop.** Verify the third click saves once, double taps do not duplicate, Escape writes nothing, custom date waits, a note appears once in the timeline, and an uncertain response offers a timeline check. Verify keyboard focus and a 375 px viewport with the floating bar present.

### Source map before implementation at `ea2b2a9`

- `src/app/(app)/leads/page.tsx:35–48,119–196,228–265` holds roles, tabs, query, derived filtering, selection and both render paths. The desktop row actually uses `variant="all"`. Surface Owner in the existing layout. Keep `src/components/nav/links.ts:19` distinct from legacy team destinations in `src/app/(app)/queue/page.tsx:4`, `leads/new/page.tsx:11`, `leads/[leadId]/page.tsx:137` and `orders/new/page.tsx:157` under the same app group.
- `src/components/leads/filter-toolbar.tsx:11–63`, `batch-edit-context.tsx:359–399`, `src/lib/leads/workspace-filters.ts:1–65` and `funnel-engine.ts:12–36` define the current controls, dirty-navigation guard, allowed values and derived rules.
- `src/lib/actions/leads-batch.ts:294–304,472–535,757` supplies row locks, precise version checks and guarded changes. Reuse `src/lib/leads/job-band.ts` and [Phase 18](../specs/phase-18-customer-hub-overhaul.md). See `src/lib/actions/leads.ts:375,436,863` for assignment rules.
- `src/components/leads/phase16-forms.tsx:199–227` calls `src/lib/actions/leads.ts:292–340`. That full form can clear omitted fields and accepts stage. A partial payload is unsafe. See `data/migrations/20261214110500_cycle_aware_lead_refresh.ts:39–49` for contact refresh.

## Acceptance before any future release

Run focused `npm test -- <affected test paths>` and lint touched files after each handoff. Then run `npm run lint`, `npx tsc --noEmit`, affected Vitest suites and `npm run build`. Confirm test database isolation and authenticated role access before any write tests. Use disposable records in an authorized test environment. A real logged interaction cannot be undone by resetting a date.

On the integrated build, repeat the run exits at desktop and 375 px, reload and verify stored values and timeline counts. Race two sessions on the same lead. Verify ops denial at the page and action, consultant and admin permissions, header and range selection, mixed quote skips, bulk Undo, Remark keyboard navigation, Grid, full Edit, Archive visibility and Analytics. Check browser Back, focus restoration, empty pages and bar overlap. Capture the build, roles and evidence. Require engineering, UI/UX and product review and resolve blockers before release. The offline mock cannot establish persistence, permissions or concurrency.
