# Phase 18 — Customer hub: one spine from enquiry to payment

**Status:** Approved v4, 2026-12-13. Passed step-3B engineering and PM specialist review (two rounds; all blocking and
should-fix findings folded in). Jason approved it and delegated every remaining decision so the slices run end to end
without waiting on him: see **Delivery without sign-off**.

**Delivery:** Done. All four slices are live: 18A and 18B on 2026-12-14, 18C on 2026-12-15 (payments go-live 07:46
SGT, enforce 08:27 SGT), 18D on 2026-12-15 (Jason waived the 7-day wait). 18D archived the eight retired lead fields
for all 599 leads in `leads_legacy_archive`; no leads were deleted. Still unproven: recording a balance against real
Zoho, which is first exercised by the first order deposited after 18C's go-live.

### Decisions made during delivery (Jason, 2026-12-14 and 2026-12-15)

These replace anything below that says otherwise.

- **Old data is not reconciled.** Orders deposited before 18C's go-live (2026-12-15 07:46 SGT) keep the pre-18C
  payment card, tick-box completion and revert rule. Nothing flags them, lists them as Outstanding or asks anyone to
  act on them. The new payment rules apply only to orders deposited after go-live. The 95 payment rows repair step 6
  wrote stay but are not shown on old orders.
- **The four price and deposit edit refusals apply to every order**, old ones included: a payment still being
  recorded, a price below what's paid, editing a deposit that is a Zoho payment, and a S$0 deposit. They are safety
  checks on an edit, not flags.
- **18D leaves old payment data alone.** Nothing the old payment card or old orders read is dropped, archived or
  reworked: `orders.balance_cents` and every `order_quotations.zoho_invoice_*`, `invoice_*`, `zoho_payment_*` and
  `payment_*` column stay. 18D no longer proves that legacy invoice values are present in the ledger.

## Why

The CRM grew as two systems that never joined. The Phase 15/16 lead funnel and the Phase 9–13/17 order and Zoho
pipeline each keep their own idea of who the customer is, what was quoted and whether the deal was won.
`customers`, the table meant to connect them, is created late, never looked up and duplicated.

Measured on the live database on 2026-12-13:

| Symptom | Evidence |
|---|---|
| A lead doesn't know its customer | 504 of 587 leads have no `customer_id`. Customer search matches name only (`leads.ts:376`). A returning customer arrives as a stranger. |
| The same person exists twice | 8 customer groups and 14 lead groups share a mobile number (last 8 digits). |
| Repeat business has nowhere to live | `orders_lead_id_unique` allows one order per lead. 11 customers have 2–3 orders, and 16 of their 24 orders have no lead. 21 orders have no lead at all. |
| "Order" means two things | `orders.current_status` begins with `order_recorded` and `quotation_sent`, which are quotes. 32 of 93 orders are unconfirmed, and ops sees all of them. |
| Lead status and order status disagree | 13 Lost leads and 2 Not Qualified leads have a live quote or order. 43 Won leads have no order. Six places in app code try to keep the two in step; the database guarantees nothing. |
| Quotes live in two places | Lead quote fields are set on 189 leads. `order_quotations` holds the real, versioned, Zoho-synced quotes on 69 orders. |
| The balance is a checkbox | Each order gets one full-value Zoho invoice; the deposit is a Zoho payment against it. The balance is only `balanceReceivedConfirmed` on the move to `completed` (`status.ts:101`). Of 61 orders at deposit or later, 11 reached it without any Zoho payment (`advanceInvoiceReviewedDeposit`). Nothing shows what is still owed. |

Code paths for each row: `.taskdelta/customer-hub-overhaul/codemap.md` (private working record).

## Decisions (Jason, 2026-12-13)

| # | Question | Decision |
|---|---|---|
| D1 | When does something become an Order? | **On deposit.** A consultation creates a job in the **Quote** stage. It becomes an **Order**, visible to ops, when the deposit is recorded. |
| D2 | A past customer enquires again | **Reopen the old lead.** One lead per customer: the lead is that customer's sales record. A new enquiry on a closed lead reopens it. |
| D3 | Invoicing | **One full-value Zoho invoice; track payments.** Keep today's invoice. Record the balance as a real payment instead of a checkbox. The CRM shows paid and outstanding. |
| D4 | Lead status vs order | **Derived from jobs.** Deposit recorded means Won. Every quote in the current enquiry declined means Lost. A consultant sets the stage by hand only within limits while a quote exists (see §D). |
| D5 | Expired quote | **Prompt the consultant.** The lead stays open and the queue shows "Quote expired — extend or mark declined". Extend pushes the expiry date out. Declining makes the lead Lost. |

Coordinator decisions, reversible, accepted by both reviewers:
- **C1 — One `orders` table.** `orders` stays as the **job** record, and a stage column carries D1. Splitting the table
  would repoint rooms, windows, photos, quotations, POs, the manufacture grid, the invoice ledger and the Zoho keys,
  all for one distinction. Enum values are unchanged, so Zoho keys, status events and the ±1 transition trigger are
  untouched. Only the labels change.
- **C2 — Manual Won survives only for a lead with no live job in the current enquiry** (deals closed outside the CRM).
  This keeps the purpose of `20261127130000_allow_manual_won`.
- **C3 — Customer identity is a mobile number *or* a Telegram chat.** 254 leads have no mobile; 130 of those are
  Telegram-only. `customers.mobile` becomes nullable. A customer with neither is allowed (legacy rows).
- **C4 — Repair decisions are made from a private, human-readable report.** The report lives outside the repo. Each
  row is pre-decided by the rules in **Delivery without sign-off**, and execute reads those choices back. Jason may
  change a cell before execute, but nothing waits for him. No one-off admin screen is built.

## Outcome

1. Every lead has exactly one customer. Every customer has at most one lead.
2. A known mobile or Telegram chat is recognised everywhere a customer is entered: lead create, lead edit, booking, and
   consultation. The user is taken to the existing customer and lead instead of creating a duplicate.
3. A customer page shows the contact details, the Zoho link, the lead with its enquiry history, every job, and the
   payments.
4. A lead holds many jobs over time. Each job belongs to one **enquiry cycle**. A cycle may hold several live jobs at
   once; curtains and mesh from one visit are two jobs.
5. Jobs show as **Quote**, **Order** or **Declined**. Ops sees only Orders, on every page, action, PDF route and reminder.
6. A quote can be **declined** with a reason. An admin can un-decline it. A consultant can bring a declined quote back
   when reopening a lead.
7. The database keeps the lead's stage consistent with its current-cycle jobs, whoever writes. A contradictory manual
   change is refused with a readable message.
8. `order_quotations` is the only quote store. A pre-quote estimate is a separate `estimated_value_cents`.
9. Payments are records of their own (deposit, balance and others) and the order shows paid and outstanding.
   `completed` requires nothing outstanding, unless an admin records why.

## Non-goals

- No change to how quotations are built, priced or synced (Phase 17 stands). "Extend" reuses the Phase 17 edit of
  `expiry_date`.
- No deposit-only or balance invoice in Zoho (D3). No marking of Zoho estimates as declined.
- No automatic lead capture from Telegram or WhatsApp.
- No relaxation of the ops lockout from leads and customers.
- The funnel engine's existing rules and their spreadsheet parity suite stay unchanged. Phase 18 **adds** one rule
  (quote expired) with its own tests, and changes only where quote inputs come from.
- Dropping `leads.name`/`mobile` is deferred. In 18B and later they are read-only mirrors written from the customer,
  and are removed in 18D.

## Target model

```
customers   hub; identity = mobile_key or telegram_chat_id; merged rows point at their survivor
 ├─ customer_zoho_links       unchanged, 1:1
 └─ leads                     one per customer (unarchived); cycle = current enquiry number
     ├─ lead_stage_events / lead_interactions / appointments / appointment_events   stamped with cycle
     └─ orders = jobs         many per lead; lead_cycle; stage quote | order | declined; drafts excluded
         ├─ order_quotations (+ versions)    the only quote store
         ├─ order_invoice_ledger             one full-value Zoho invoice (unchanged; deposit claim owner)
         └─ order_payments                   deposit / balance / other, each with its own claim state (new)
```

## Behaviour by area

### A. Customer identity (18A)

**Find-or-create**
- One helper, `src/lib/customers/identity.ts` → `findOrCreateCustomer(trx, {name, mobile, telegramChatId})`.
- It matches unmerged customers on `mobile_key`, then on `telegram_chat_id`. If neither matches, it inserts a new
  customer.
- `mobile_key` is the last 8 digits, and null below 8 digits **or for a placeholder number**: one digit repeated
  (`99999999`), or `12345678`, `87654321`, `91234567`, `98765432`. Live data uses `91234567` and `99999999` as
  fillers across five different people. The list is one exported constant, shared by the helper, the backfill and
  repair.
- `mobile_key` is a plain column written only by `identity.ts` (on create, on an explicit mobile edit, and by the
  consultation save in `order-customer.ts:265-270`). It is not a generated column.
- `customers.identity_suppressed boolean not null default false` marks a customer kept separate from another with the
  same number. Both unique indexes and every identity lookup exclude suppressed and merged rows, so a later save that
  recomputes `mobile_key` never collides. The same applies to a shared Telegram chat.
- An automatic match does not overwrite the stored name. The UI shows "Saved as <name>".
- Explicit edits do change the name: on the customer page, in lead quick-edit, and through the consultation form
  (`order-customer.ts:265-275`, kept).
- `resolveOrderCustomer`, `bookAppointment` and lead create all go through this helper.

**Search**
- `searchCustomers` matches on name `ilike` OR on `mobile_key`, for 4 or more digits typed, OR on Telegram chat.
- The picker's mobile pre-fill now finds the customer.

**Lead create (single and batch)**
- The customer is resolved first.
- If the customer's lead is **open** (Active or Unresponsive), the create is refused with "<name> already has an
  open lead <lead_ref>" and a link to it.
- If the lead is **closed** (Won, Lost or Not Qualified), the user is offered **Reopen** (§B).
- In 18A, before cycles exist, the closed case shows "<name> already has lead <ref>. Open it and change its stage to
  continue." That works today, and the create never makes a duplicate.
- Batch create reports each conflicting row and doesn't fail the whole batch.

**Mobile collision on edit**
- Applies when a Telegram-only lead gains a mobile that belongs to another customer. The edit shows "Matches
  <customer>, lead <ref>".
- A consultant may **Link** them when at most one side has jobs and no Zoho conflict exists (rule A-Z below). This
  performs a merge.
- Otherwise the message reads "Ask an admin to merge" and the edit is not saved.
- The same match → Link / ask-admin handling applies in **booking** (`bookAppointment`) and in the **consultation
  customer block**, which is where a mobile is usually first captured.
- A lead's customer is never repointed silently. The unconditional `leads.customer_id` write in
  `appointments.ts:31` is removed.
- The unique index is never the user's error message.

**Customer page `/customers/[customerId]` and list `/customers`** (consultant and admin)
- Shows contact details (editable), Zoho link status, the lead (stage, owner and each cycle's outcome), and jobs
  (display id, stage, status, quoted, paid, outstanding).
- Payments appear from 18C onward.
- Customers with an Order in any earlier cycle show a **Past customer** badge, here and on lead lists.

**Merge** (admin; consultant only within the Link rule)
- A preview lists exactly what moves, and the user confirms.
- The survivor is always the customer with a Zoho link.
- **Rule A-Z:** the merge is refused unless every `order_invoice_ledger.customer_id` and every
  `order_quotations.zoho_contact_id` across both customers' jobs equals the survivor's Zoho contact, or is null.
- This preserves the binding that `service.ts:56-58` and `zoho/customer-link.ts:27-46` rely on.
- `customer_zoho_links` therefore never moves.
- Runtime Merge and Link use the same repair-actor branch and `set constraints … deferred` as the repair script. The
  branch is accepted for admins, and for consultants within the Link rule.
- From the 18B enforce onward, each customer has a single lead. Merging two customers that both have leads therefore
  merges the leads into cycles. A consultant's Link is refused when both leads are open or both have a scheduled
  appointment; an admin then picks the surviving enquiry (scenario 21b).

### B. One lead per customer, enquiry cycles (18B)

**Reopen** (any consultant, or admin) applies to Won, Lost and Not Qualified leads. Unresponsive is not closed
(Phase 16): a new message continues the current cycle through the normal log update.

The reopen dialog:
1. Asks for the new enquiry's source (default *Existing Customer*), an optional note, and the owner (defaults to the
   current owner; can be reassigned).
2. Lists any **live** quote-stage job from the old cycle. The user must either decline it, choosing a reason, or carry
   it into the new cycle.
3. Lists **declined** quotes from the old cycle. Each one can be brought back: un-declined and carried into the new
   cycle. This covers a returning Lost customer who accepts the old quote.

Effects:
- `cycle += 1`; `funnel_stage = 'Qualify Lead'`; `closure_reason`, `last_outcome` and `dismissed_recommendations` are
  cleared; `next_action_date = today (SG)`.
- A `reopened` stage event is written, carrying the cycle, source and note.
- Carried jobs get `lead_cycle = new cycle`, after which derivation (§D) applies at once.
- **Statement order, in one transaction:**
  1. Update the lead first: `cycle + 1`, Qualify Lead.
  2. Then run one UPDATE per carried or brought-back job, setting `lead_cycle` and clearing `declined_*` together.

  This order means derive writes a new-cycle event, and the guard never sees a stale cycle.

**Cycle-aware follow-up count**
- `refresh_lead_interaction_state` counts only current-cycle interactions.
- `lead_import_baselines` gains a `cycle` column, set to 1 by the backfill and to the merged lead's cycle by repair
  step 3. A baseline applies only when its cycle equals `leads.cycle`.
- `scripts/verify-derivations.ts` is updated to match.

**Stamping**
- New appointments, appointment events, interactions, stage events and jobs are stamped with the lead's current cycle
  by BEFORE INSERT triggers, so writers that omit the cycle still get it.
  - The triggers fill the cycle only when it is null, because repair and merge insert explicit cycles. There is no
    column default.
  - A BEFORE UPDATE OF `lead_id` trigger on `orders` also stamps `lead_cycle` when an old-code link leaves it null.
  - The 18B enforce adds NOT NULL, plus `check ((lead_id is null) = (lead_cycle is null))` on orders.
- `lead_stage_events` gains `kind` (`stage` | `reopened` | `merged`) and `note`.
  - Today `to_stage` is NOT NULL and `source` is restricted to `user`/`system`
    (`202608281300_lead_interactions.ts`).
  - `reopened` and `merged` rows carry the stage the lead ended in.
- The queue, recommendations, priority and pipeline consider the current cycle only.
- The lead page shows earlier cycles collapsed, with dates, jobs and how each ended.

### C. Quote vs Order (18B)

**Stage and labels**
- `orders.stage` is generated: `declined` when `declined_at` is set; `quote` for `order_recorded` and
  `quotation_sent`; `order` otherwise.
- Drafts (`is_draft`) are never counted, listed for ops, or derived.
- Labels: "Quote — draft" and "Quote — sent".
- The timeline shows a divider: "Became an order — deposit recorded <date>".

**Navigation**
- `/orders` has tabs **Quotes**, **Orders** and **Declined**. Consultants land on Quotes; admins on Orders.
- Ops have no tabs; they see Orders only.
- The dashboard counts Orders, plus an "Open quotes" stat (count and value).
- The Quotes tab shows each quote's age, expiry, and the expired prompt. Quotes on a lead that is already Won (a
  second job) are therefore still followed up.

**Ops visibility**
- One helper, `assertOrderVisible(session, order)`, makes ops get not-found on a page and a refusal from an action
  whenever `stage ≠ 'order'`.
- It is applied to:
  - the order detail and manufacture pages
  - PO, receipt and invoice PDF routes
  - `status.ts`, including `addStatusNote` (:397)
  - `manufacture.ts`, `procurement.ts`, `logistics.ts`, `fulfilment.ts`, `completion-photos.ts`, `photos.ts`
  - `setOrderReference` (`orders.ts:1401`)
  - quotation reads (`quotations.ts:54,444,457,707`)
  - `previewOrderInvoice` and `invoiceContext` (`service.ts:74`)
  - reminders (`reminders/load.ts`, `/api/reminders`)
  - list and dashboard queries
- Quote-stage invoice and deposit actions become admin-only, including the role check inside SQL
  `confirm_order_invoice_deposit`. Every deposit recorded to date was recorded by an admin (50 of 50).

**Decline** (owning consultant or admin) applies to a non-draft quote-stage job.
- Requires a reason from the `LeadClosureReason` list and allows an optional note.
- Sets the `declined_*` fields and writes `[QUOTE DECLINED] reason`.
- While a job is declined, quotation edits, sync, and deposit actions on it are refused.
- **Un-decline** (admin) clears the fields and adds a note.

**Expiry (D5)**
- Effective expiry = `order_quotations.expiry_date` ?? `sent_at` + the pricing setting `quote_valid_days_default`
  (initially 7, today's lead default). 62 of 69 quotations have no expiry date.
- The funnel engine raises "Quote expired — extend or mark declined". It replaces the existing quote-aged
  recommendation for the same quote, so the two never show together.
- **Extend** opens the Phase 17 quotation edit with the expiry field focused.

**Consultation start (`/orders/new`)**. All three of today's entry points are kept, and every new job attaches to the
customer's lead:

| Entry | Today | Phase 18 |
|---|---|---|
| From a lead at Attend Appointment | creates the lead's single order | **kept.** The stage gate applies only to the first job of a cycle. |
| From an existing customer (`loadRepeatCustomerRows`) | creates a lead-less order | **replaced.** Resolves the customer's lead. Open lead: the job joins the current cycle. Lost or Not Qualified lead: the Reopen dialog first. **Won lead:** offers **Add to this enquiry** (the job joins the current cycle and the lead stays Won) or **New enquiry** (Reopen). Add is offered only when the cycle holds an order, and is the default when that order is under 30 days old. A manually-Won lead with no order goes through New enquiry. |
| Walk-in (no lead) | creates customer + order, no lead | **replaced.** `findOrCreateCustomer` first. A matching mobile or Telegram follows the existing-customer row above. A genuinely new walk-in gets a lead (source chosen in the form, default Other) at Send Quotation, with owner and assigned consultant = the creator and `next_action_date` = today, then the job. |

- Without `orders_lead_id_unique`, a double-submit could create two jobs. Every consultation submit therefore carries
  a client-generated idempotency key, stored on `orders` (unique), so a repeated submit returns the first job.
- A second **same-product-line** live job in one cycle asks for confirmation ("Another curtain quote for this
  enquiry?").
- Curtain plus mesh is normal and does not prompt.

### D. Lead stage from jobs (18B)

A database trigger is the right mechanism: SQL functions such as `confirm_order_invoice_deposit` write status events,
so no single app function sees every change.

**Function `public.derive_lead_from_jobs(lead_id)`**
- Declared with `security definer`, `set search_path = ''`.
- Called by an AFTER INSERT/UPDATE/DELETE trigger on `orders`. The UPDATE trigger watches `current_status`,
  `declined_at`, `is_draft`, `lead_id` and `lead_cycle`. It runs for both the old and the new `lead_id`.
- It is a no-op when none of those five columns is distinct from its old value. Note events re-set `current_status`
  to the same value, so they don't trigger it.
- Otherwise it re-derives, and it writes the lead only when the lead's current stage is outside the band.
- On INSERT, there is no status event yet, so the actor is the order's creator.
- It considers the non-draft jobs where `lead_cycle = leads.cycle`. "Sent" means `current_status = 'quotation_sent'`.
- The **allowed band** is the set of stages a consultant may hold the lead in, given those jobs:

| Current-cycle jobs | Allowed band (manual stage edits inside it are kept) | If outside the band, derive sets |
|---|---|---|
| any `order` | Won | Won / Customer Confirmed |
| else any `quote` sent | Decision Pending, Collect Deposit | Decision Pending / Quotation Sent |
| else any `quote` draft | Send Quotation | Send Quotation, `last_outcome` null (a revert from sent must not leave "Quotation Sent") |
| else ≥1, all `declined` | Lost or Not Qualified (derive sets Lost; the guard does not lock it, so a consultant may move the lead on) | Lost, `closure_reason` = latest declined reason, default `Other`; `last_outcome` Customer Declined |
| none | any (manual, today's rules) | not touched |

- When it moves the lead, the function writes the `lead_stage_events` row itself. The actor is the latest status
  event's `created_by`, or `declined_by`.
- `leads_derive_status` then sets `lead_status` as it does today.

**Guard: BEFORE UPDATE OF `funnel_stage` on `leads`**
- Fires only when the value changes.
- While a live current-cycle job exists, it raises `lead_stage_owned_by_job` for any stage outside the allowed band.
  In practice that is Won without an order, Lost or Not Qualified, or any stage before Send Quotation.

**Actions and UI**
- Actions return the result-object pattern, because production redacts thrown errors (`status.ts:379-381`). The
  message reads: "This lead follows quote <display_id>. Decline the quote to mark it lost."
- `bookAppointment` and cancel/no-show (`appointments.ts:31, 79-82`) skip their stage write when a live
  current-cycle job exists.
- Phase 16 recommendation **Accept** behaves as follows while a job exists:
  - *customer-declined* opens **Decline quote**.
  - *customer-confirmed* shows "Ask an admin to record the deposit".
  - *quotation-sent → Collect Deposit* and *quote-aged* keep working inside the band.
- Batch edit shows the refusal per row.

**Removed from app code**
- The six order→lead sync sites: `status.ts:252-270, 357-374, 523-541`; `quotations.ts:830-842`;
  `invoices/service.ts:317`; and `completeAppointmentForOrder`'s forced Send Quotation (`order-customer.ts:69-74`).
- The `leadMilestoneForOrderStatus` / `leadStateForRevertedOrderStatus` mappings.
- The appointment fallback in `resolveLeadForOrderSync`.
- `markLeadAsWon` no longer links orders. It is offered only when there is no live current-cycle job (C2).

### E. One quote store (18B)

- A query helper `leadCurrentQuotes(leadId)` returns the current cycle's live quote-stage jobs with their latest
  quotation: `sent_at`, effective expiry, total and `display_id`.
- **Pipeline value and priority use the sum of live sent quotes.** With none, they use `estimated_value_cents`.
- The quote-aged rule uses the oldest live sent quote.
- The calendar event text lists the quotes.
- The engine's input shape is unchanged.
- `estimated_value_cents` is a new column, backfilled from `latest_quote_cents` (expand-safe: the old column stays
  until 18D). It is labelled "Estimated value" on lead forms.
- `confirmQuotationSent`, `applyQuotedPrice` and `status.ts` stop writing lead quote fields. The batch editor and the
  workbook import write `estimated_value_cents` instead.
- No follow-up is lost. None of the 128 job-less leads that carry lead quote fields has a `quotation_sent_at`, so the
  quote-aged nudge has never fired for them.

### F. Payments (18C)

**`order_payments` table**
- Columns:
  - `id`, `order_id`, `kind` (`deposit` | `balance` | `other`), `amount_cents > 0`, `received_on`
  - `source` (`zoho` | `crm_recorded` | `legacy_checkbox` | `admin_settlement`)
  - `state` (`pending` | `uncertain` | `linked` | `released`), `claim_token`, `reference text unique`
  - `released` marks a claim given up before anything was sent to Zoho. Released rows don't count towards paid and
    are excluded from the in-flight index.
  - A `pending` or `uncertain` row blocks completion and any further payment on the order.
  - `zoho_payment_id text unique`, `zoho_payment_number`, `note`
  - `recorded_by`, `created_at`, `voided_at`, `voided_by`, `void_reason`
- A partial unique index allows at most one `pending`/`uncertain` row per order.
- The ledger keeps owning the deposit claim. `order_payments` owns balance and other claims.

**Paid and outstanding**
- A view `order_money(order_id, invoiced_cents, paid_cents, outstanding_cents)` computes them. They are not stored on
  `orders`, which the lock trigger protects.
- `invoiced_cents` = the total in the ledger's invoice document.
  - `service.ts:252` aligns `price_quoted_cents` to that total only when an invoice is adopted, and
    `amendOrderPayment` can make the two diverge later.
  - When they differ, the money block flags it, and balance writes are refused until an admin reconciles the invoice.
- `balance_cents` stays (the pre-go-live payment card reads it; 18D does not drop it).
- `amendOrderPayment` refuses a price below paid.

**Deposit**
- `finalizeVerifiedDeposit` (`service.ts:312-320`) inserts a `deposit` row (`zoho`, `linked`) with
  `on conflict (zoho_payment_id) do nothing`, because re-verify returns early.
- `advanceInvoiceReviewedDeposit` inserts a `deposit` row with source `crm_recorded` and amount `deposit_cents`.
- `findDepositPayment` (`deposit-verification.ts:25`) selects by deposit reference or stored id. It tolerates other
  payments that `order_payments` already knows about, so a balance payment no longer breaks deposit reconcile.

**Record balance** (admin, order stage, invoice linked)
- Amount defaults to outstanding and must be ≤ outstanding.
- **Check Zoho** lists the invoice's Zoho payments that `order_payments` doesn't know about. The admin can **adopt**
  one (no Zoho write). Adopting supersedes any `legacy_checkbox` row for that order.
- Otherwise the CRM creates a payment:
  - Claim: insert a `pending` row and allocate a stored reference `CRM-<display_id>-BAL-<n>`.
  - Create the Zoho customer payment, then verify by reference, then mark the row `linked`.
  - A timeout or an unknown outcome leaves the row `uncertain`, and recovery searches by reference.
  - No retry ever creates a second Zoho payment.
- Payment mode and account reuse today's deposit config (`getZohoDepositPaymentConfig`, `books.ts:138`: PayNow and
  `ZOHO_PAYMENT_ACCOUNT_ID`). No new environment variable.
- Record balance refuses an order at `deposit_received` or later that has no deposit row ("Payments are still being
  migrated").
- If Zoho is down, nothing is recorded and the message says so.

**Void** (admin): requires a reason. The void happens in the CRM only, and the admin is told to reverse the payment
in Zoho.

**After a void or a revert**
- A completed order with a void stays `completed` but appears in **Outstanding**.
- Reverting below `deposit_received` is refused while non-void payments exist (this extends the existing guard).

**Completion**
- `installation_completed → completed` requires outstanding = 0. An admin can instead record a settlement
  (`admin_settlement`) with a reason.
- Ops see: "S$X outstanding — an admin must record the balance before completion."
- The checkbox is removed.
- The fulfilment→completed path in the status validator stops keying on the checkbox note text
  (`20261126091000:10`).

**Display and filter**
- Order page money block: Quoted · Invoiced (Zoho no.) · Paid (each payment, with its source) · Outstanding.
- The Orders list gains an **Outstanding** filter for admins: stage order, outstanding > 0, and status
  `installation_completed` or later, or a payment voided after completion. This list is how an admin learns that ops
  is blocked.
- **No linked Zoho invoice** (some legacy orders): Record balance still works. It records a `crm_recorded` balance
  row, labelled "recorded in CRM — no Zoho invoice", so a real receipt is never logged as a settlement.

### G. Roles

| Capability | consultant | ops | admin |
|---|---|---|---|
| Customers list/page; edit contact | yes | — | yes |
| Merge customers | Link rule only | — | yes |
| Lead create / reopen (with owner reassignment) | yes | — | yes |
| Quotes tab and quote pages | yes (edit own) | — | yes |
| Decline quote / bring back on reopen | own / yes | — | yes |
| Un-decline outside reopen | — | — | yes |
| Orders list & detail (stage order) | yes | yes | yes |
| Record deposit (quote → order) | — | — | yes |
| Record / adopt / void balance, settlement | — | — | yes |
| Advance order status | — | yes | yes |

Every action keeps `requireRole`/`requireSession` and checks stage and ownership itself. RLS is not enforced.

## Data repair

Repair runs through `npm run phase18:repair -- --step <n>` (dry run, the default) and
`npm run phase18:repair -- --step <n> --execute --yes`. The slice session runs both (see **Delivery without
sign-off**).

- **Report.** Each dry run writes a private report to `~/drapeworks-private/phase18/<step>-report.md`, outside the
  repo, because it contains names.
- **Report content.** One row per decision, in plain words, with the recommended choice and a decision cell.
- **Decisions.** The dry run fills every decision cell from the default rules and marks it `auto`. Execute reads the
  cells back and prints a summary (e.g. "12 merge, 2 keep separate, 0 undecided"). Without `--yes` it asks for
  confirmation; `--yes` is for unattended runs. Rows left undecided are skipped, and anything an enforce migration
  depends on blocks that migration. The rules leave no row undecided.
- **Execution.**
  - Every step is idempotent and runs in one transaction.
  - Orders are locked before leads, as the existing code does.
  - The run uses a transaction-local repair actor (see the schema notes).
  - It is rehearsed rollback-only against live data, following the `verify-phase16-migrations.ts` pattern.

| Step | Slice | What | Report row example |
|---|---|---|---|
| 1 Customer dedup | 18A | 8 mobile groups. Survivor: the Zoho-linked customer; else the one with the most jobs; else the oldest. Groups with different names or failing rule A-Z go to manual. Repoints `leads`, `orders` and `appointments`. Sets the loser's `merged_into_id`. | "Tan Wei Ming (…4567, 2 jobs, Zoho linked) and Wei Ming Tan (…4567, 0 jobs) → **Merge into first** / Keep separate" |
| 2 Lead → customer | 18A | 504 leads. Matches on `mobile_key` then Telegram; otherwise creates a customer from the lead. Collisions with step-1 manual groups go to manual. | Only manual rows are listed. |
| 3 Lead merge into cycles | 18B | 14 groups plus any from step 2. Survivor: the **open** lead; with none open, the latest. More than one open lead, two scheduled appointments, or different names go to manual. Earlier leads become cycles 1..n-1 in `created_at` order, and the survivor is renumbered last. Stage events, interactions, appointments, appointment events and jobs move with their cycle. Each loser's final state becomes a closing `merged` event. | "Lead L-0142 (Lost, Price, 3 Oct) and L-0388 (Active, Qualify) → **Merge as cycles** / Keep separate" |
| 4 Lead-less jobs | 18B | The 19 customers without a lead get one (source *Existing Customer*). The 21 jobs without a lead attach to it as **past** cycles: jobs within a 30-day gap share a cycle. They never become the current cycle of an open lead. | Listed for information only. |
| 5 Drift | 18B | Sweeps existing drift (it does not enable derive). Runs derivation for every lead and lists **every** stage flip with a recommendation. Example: the 13 Lost and 2 Not Qualified leads holding quote-stage jobs. Derivation never overwrites a `last_outcome` newer than the job's latest event. | "L-0207 Lost (Price) 3 Oct; quote Q-123 S$2,400 sent 20 Sep → **Decline the quote** (lead stays Lost) / Reactivate lead" |
| 6 Payments | 18C | 50 ledger payments become `deposit` rows (`zoho`), verified against Zoho. 11 deposits recorded without Zoho become `crm_recorded`. Each completed order with the checkbox note becomes a `legacy_checkbox` row (price − non-void paid). Completed orders without the note, and Zoho invoices with extra payments, are listed. | "Order 2026-031 completed 4 Nov, no balance note, outstanding S$1,850 → **Record settlement** / Leave outstanding" |
| 7 Lead quote fields | 18B | Copies every non-null lead quote field into `lead_legacy_quotes`; sets `estimated_value_cents`. | none |

## Schema and rollout

Order of work in every slice: expand migration → code deploy → repair → enforce migration in a later commit, with a
preflight that refuses while blocking rows remain.

Push to main deploys. The slice session runs `npm run db:migrate` and repair `--execute` itself. Each migration is
applied **before** the push of code that needs it. After each migration, run `db:codegen`,
re-apply the `order_shipments` narrowings, and gate on `tsc`. The ledger types already live in
`src/lib/db/invoice-ledger-schema.ts`; extend them there.

| Slice | Expand (old code stays safe) | Code | Enforce (later commit) |
|---|---|---|---|
| **18A Identity** | Before `leads.customer_id not null`: `scripts/sync-leads-workbook.ts` and the seed/import scripts resolve a customer through the identity helper. customers: `mobile` nullable, `mobile_key` (null below 8 digits), `telegram_chat_id`, `merged_*`. Recreate the FK `orders(lead_id, customer_id) → leads(id, customer_id)` as `NO ACTION DEFERRABLE INITIALLY IMMEDIATE`. Add a repair-actor branch to `reject_locked_order_edit` that permits only `customer_id`, `lead_id` and `lead_cycle` changes under a transaction-local setting. | §A: identity helper, search, create/edit collision, customer page and list, merge/link, Past-customer badge (computed) | after steps 1–2: unique `mobile_key` and `telegram_chat_id` (where unmerged); `leads.customer_id not null` |
| **18B Jobs & cycles** | leads `cycle`, `merged_into_lead_id`, `estimated_value_cents`; `cycle` on child tables and `lead_import_baselines`; `lead_stage_events.kind`/`note`; orders `lead_cycle`, `declined_*`, `stage`, idempotency key; drop `orders_lead_id_unique`; stamping triggers; `lead_legacy_quotes`; `quote_valid_days_default` setting; backfill `cycle`/`lead_cycle = 1` for every linked row (under the repair actor, because locked orders are touched), **then** create the **derive trigger**. Derive must never see unbackfilled jobs: it is created disabled, and enabled by its own small migration applied after steps 3-5 execute and **before** the 18B code push, so the app is never without a lead sync. `lead_stage_events.kind` has `default 'stage'` so old code still inserts. The guard evaluates `NEW.cycle`. | §B–§E | after steps 3, 4, 5, 7: unique `leads(customer_id)` where unarchived and unmerged; **then the guard trigger** |
| **18C Payments** (after 18B; see Delivery) | `order_payments`, `order_money` view; relax the fulfilment→completed validator so it no longer requires the balance note text | dual-write, check/adopt/record/void, money block, Outstanding filter | after step 6: the completion gate |
| **18D Contract** (≥1 week after 18B and 18C) | copy every column to be dropped into a `leads_legacy_archive` table first | remove compatibility reads and the 18B mirror writes of the lead columns | drop `leads.name`, `mobile`, `telegram_chat_id`, `latest_quote_cents`, `quotation_sent_at`, `quotation_breakdown`, `quote_valid_days`, `latest_quote_note`, each only after a grep shows no remaining reader of that `leads` column. Old payment data stays: `orders.balance_cents` and the `order_quotations` invoice and payment columns are **not** dropped (see Decisions made during delivery) |

## Acceptance scenarios

**Identity (18A)**
1. Creating a lead whose mobile matches a customer in another format (`+65 9123 4567` vs `91234567`) links that
   customer. No new customer is created.
2. Creating a lead for a customer with an open lead is refused, with a link to the lead. A closed lead is never
   duplicated.
3. In the picker, 4 or more digits of a mobile find the customer, and the lead's mobile pre-fill finds it immediately.
4. A Telegram-only lead gets a customer keyed by chat id. A second create with the same chat id resolves to it.
5. A Telegram-only lead's edit adds a mobile belonging to a past customer. The edit shows the match. A consultant
   links them when rule A-Z passes; otherwise they see "ask an admin".
6. An admin merge moves leads, jobs and appointments. A merge failing rule A-Z is refused and names both Zoho contacts.
7. After repair and enforce, every lead has a customer and no two unmerged customers share a `mobile_key`.

**Jobs, cycles and stage (18B)**
8. A new consultation from a lead creates "Quote — draft" under Quotes. Ops can't see it in lists, by URL (not
   found), from any action, from PDF routes or in reminders. Ops opening an old link gets not found.
9. Confirming a sent quotation moves the lead to Decision Pending / Quotation Sent through the trigger alone. Moving
   the lead to Collect Deposit by hand is kept.
10. Recording the deposit moves the job to Orders, visible to ops, and moves the lead to Won.
11. Curtain and mesh in one cycle, with mesh declined and curtain deposited: the lead becomes Won. Declining both
    instead makes it Lost with the latest reason. The pipeline value while both were live was their sum.
12. Setting a lead with a sent quote to Lost from the lead editor is refused with the readable message. A lead with no
    job can still be set Won by hand.
13. Booking or cancelling an appointment on a lead with a live quote leaves the lead's stage alone.
14. Returning Won customer: Reopen makes cycle 2, Qualify Lead, source Existing Customer. The new quote drives the
    lead; the cycle-1 order is unaffected and still visible to ops.
15. Returning Lost customer accepting the old quote: in the reopen dialog, Bring back makes the quote live in cycle 2
    and the lead Decision Pending. The deposit then makes the lead Won.
16. Reopening with a live old-cycle quote forces decline-or-carry. Nothing is left orphaned.
17. A walk-in consultation creates customer, lead and job. A consultation from an existing customer with a closed lead
    goes through Reopen first.
18. An admin revert `deposit_received → quotation_sent` returns the job to Quotes and the lead to Decision Pending.
19. An expired sent quote (no `expiry_date`; sent 8 days ago) shows the expired prompt. Extend opens the expiry edit.
    The lead stays open.
20. Lead pages, priority, pipeline and calendar text show the current quotes; a lead with no quote shows the estimated
    value. The spreadsheet parity suite passes unchanged.
21. Reopening an Unresponsive lead is not offered. Logging a new message continues the cycle, and
    `unanswered_followups` counts only current-cycle messages.

21a. **Booking match.** A consultant books an appointment for a Telegram-only lead and enters a mobile that belongs
     to a past customer. The match is shown; Link merges the two (rule A-Z) and the lead's customer is never
     repointed silently.
21b. **Merging two leads.** An admin merges two customers that each have a lead (one Lost, one open). The open lead
     survives; the Lost lead becomes an earlier cycle with a `merged` event. If both leads are open, a consultant's
     Link is refused, and an admin picks the surviving enquiry; the other enquiry's live quotes are carried into it.
21c. **Add-on after deposit.** The curtain order is deposited; a week later mesh is quoted from the existing-customer
     entry. "Add to this enquiry" is preselected, and the lead stays Won. Declining the mesh leaves the lead Won.
21d. **Walk-in with a known mobile.** The consultation resolves to the existing customer and follows the
     existing-customer row. A new walk-in creates a lead owned by the creator, due today.

**Payments (18C)**
22. A deposit (each of the three paths) creates exactly one deposit row in the same transaction. Re-verify adds none.
23. A balance payment creates one Zoho payment with a stored `-BAL-1` reference, and outstanding becomes 0. A
    simulated timeout followed by retry does not create a second Zoho payment. Deposit reconcile still works afterwards.
24. Two partial balance payments (`-BAL-1`, `-BAL-2`) sum correctly.
25. **Check Zoho** shows a payment entered by the accountant; adopting it writes nothing to Zoho.
26. With Zoho down during a balance payment, nothing is recorded and the message is readable.
27. Ops are blocked at completion with the outstanding message. After an admin records the balance, ops complete.
28. Voiding a payment on a completed order puts it in Outstanding, and the order stays completed.
29. Consultants and ops are refused by the action itself (not only by a hidden button) for record, adopt, void and
    settle.

**Repair**
30. Each step's dry run writes its private report with readable rows. Execute applies only decided rows, is idempotent
    on re-run, and enforce refuses while blocking rows are undecided.

**Browser save gate (all slices)**
- Each of these is entered, saved through the real UI, reloaded and confirmed: lead create, collision link, reopen
  (including carry and bring-back), customer edit and merge, decline and un-decline, balance record, adopt, void.
- They run against a local disposable cluster with synthetic fixtures; no Jason login is needed. The old cluster
  at `/tmp/drapeworks-priority-pg` is broken. Each slice rebuilds it: `initdb` under
  `~/drapeworks-private/pg`, port 55439, then `scripts/bootstrap-local-supabase-stubs.ts`,
  `scripts/setup-priority-local.ts` and `scripts/seed-local-admin.ts`, updating those scripts for the new schema
  (e.g. seeded leads need a customer after 18A). Roles switch with `scripts/set-pricing-calculator-role-local.ts`.
  Screens run on `scripts/start-priority-local.mjs` (port 3003, `LOCAL_DEV_AUTH_BYPASS`). Derive is enabled there
  by the same migrations.
- No live Zoho write is made for QA: there is one live org. Deposit, balance record, Check Zoho / adopt, timeout and
  Zoho-down run on the stateful fake-Zoho stack (`scripts/seed-zoho-fullflow-local.ts`,
  `scripts/start-zoho-fullflow-local.mjs`, port 3006).

## Risks

| Risk | Mitigation |
|---|---|
| A wrong merge joins two different people | Exact 8-digit match only; placeholder numbers never match. Different names stay separate by default. Rule A-Z. Every decision is in a readable report. Losers are kept and point at the survivor, never deleted, and an admin can merge later from the UI. |
| The derive trigger fights the Phase 16 triggers or app writes | The trigger reacts only to job stage changes. The allowed band keeps legitimate manual stages. Appointment writes skip while a job exists. The guard ships last. Rehearse rollback-only against live data first. |
| A duplicate Zoho payment | A reference stored at claim; verify by reference; one in-flight row per order; adopt before create. |
| Old code against the new schema during a deploy | Every expand migration is additive (no renames); FK made deferrable; constraints and guard arrive in later enforce commits. |
| Ops lose something they relied on | Quotes were never ops work (50 of 50 deposits recorded by admins). Completion is gated with a clear message and an admin path. |
| Codegen wipes type narrowings | Re-apply the `order_shipments` unions; gate on `tsc`. |

## Delivery without sign-off

Jason, 2026-12-13: "i dont want myself to be the blocker … make sure that you have all the details to implement e2e
without my approval." This section settles every point that would otherwise wait for him. Live figures below were
read on 2026-12-13 (read-only).

### Who does what

- A coordinator session (Claude Opus 5.5) owns the phase. Each slice runs in its **own session**, which follows the
  Devin workflow (`rules/workflow/devin-orchestration.md`): Devin writes the code, the session verifies, reviews,
  commits to `main`, migrates, repairs and pushes.
- **One slice at a time, in order 18A → 18B → 18C → 18D.** Devin runs only in the main checkout (worktrees are refused
  as untrusted), and work stays on `main`, so two slices can't build at once. 18C follows 18B because its Outstanding
  filter and Record balance use `orders.stage`.
- When a slice finishes, it reports to the coordinator, which starts the next slice session. 18D starts no earlier
  than 7 days after 18C's enforce; the coordinator schedules it.
- Slice records live in `.taskdelta/customer-hub-overhaul/<slice>/` (private, untracked). Each slice commits only its
  own files; the untracked files already in the checkout (`scripts/*-local*`, `docs/prototype/leads-bulk-edit.html`,
  `docs/plans/`, `docs/reviews/`, `.taskdelta/`) are never staged.

### Default repair decisions

Same person = the same real 8-digit mobile (or Telegram chat) **and** names that share at least one word (case and
punctuation ignored), or one name is blank. Anything else is kept separate. Name words: split on non-letters,
lowercase, drop salutations (mr, mrs, ms, mdm, miss, dr) and one-letter words.

| Step | Default | Live today |
|---|---|---|
| 1 Customer dedup | Merge when same person and rule A-Z passes. Otherwise keep separate: the survivor-ranked customer (Zoho link, then most jobs, then oldest) holds the identity; the other gets `identity_suppressed = true` and a note naming the other customer. | 8 groups: 2 are placeholder numbers (no action), 2 merge, 4 stay separate (3 with unrelated names, 1 with two different Zoho contacts). |
| 2 Lead → customer | Match by the same-person rule. A lead whose mobile matches a customer with an unrelated name gets its own customer with `identity_suppressed = true`. Order: existing customers first, then leads open-first, newest first; the first record holds the identity. | 504 leads. |
| 3 Lead merge into cycles | Group leads by shared `customer_id` after step 2 and merge every group (no second name test). With more than one open lead, the survivor is the one with the latest interaction; the other closes into an earlier cycle with a `merged` event, and its live quote-stage jobs carry into the survivor's current cycle. Scheduled appointments all move to the survivor's current cycle. | After placeholders and archived leads: 5 groups, no jobs, no scheduled appointments; 1 shares a name and merges, 4 stay on separate customers. |
| 4 Lead-less jobs | New lead: channel Other, source Existing Customer, `lead_ref` from the normal allocator, owner = the latest job's consultant, else the presales owner; `first_initiated_at` = earliest job. Jobs are grouped by 30-day gaps in date order. For a new lead the last group is the current cycle and derivation sets the stage. For an existing lead the groups are inserted before its current cycle, which is renumbered last. | 19 customers, 21 jobs. |
| 5 Drift | A closed lead (Lost / Not Qualified) holding a quote-stage job: **decline the quote** with the lead's `closure_reason` (default `Other`); the lead keeps its stage, because the all-declined band is **Lost or Not Qualified** (this amends the §D table). Any other flip: apply derivation. Enabling the derive trigger is part of this execute. | 13 Lost + 2 Not Qualified leads with quote-stage jobs; Active leads with quotes move into their band. The 43 Won leads without a job are untouched. |
| 6 Payments | Ledger payments → `deposit` (`zoho`). CRM-only deposits → `crm_recorded`. Completed order with the balance note → `legacy_checkbox`. Completed order without the note → **leave outstanding** (it shows in the admin Outstanding list). The ledger's payments were verified against Zoho when recorded, so step 6 makes **no Zoho calls** (this Mac has no `ZOHO_TOKEN_ENCRYPTION_KEY`). Extra Zoho payments are found later by an admin with Check Zoho. Step 6 runs before the 18C code push and again after it (idempotent), so no deposited order is ever shown without its deposit row. | 37 completed: 36 with the note, 1 without. |
| 7 Lead quote fields | As specified. | 189 leads. |

### Order of work inside a slice

1. Build: Devin writes the expand migration, the repair steps and the code. Focused tests, `tsc`, lint, the browser
   save gate on the local stack, and specialist review (engineering, plus PM/UI-UX where the slice changes screens).
   Nothing is pushed yet.
2. Expand: rehearse rollback-only against live data, commit the migration alone, `npm run db:migrate`, push. Then
   `db:codegen` (keep only relevant lines; re-apply `order_shipments` narrowings) and `tsc`.
3. Repair before code: dry run → report → rehearsal (`--rehearse`, a flag of the same script) → `--execute --yes`.
   In 18B, then apply the enable-derive migration.
4. Code: commit and push. Re-run the repair dry run; if rows were written in between, execute again; the final dry
   run must show 0 changes.
5. Enforce: the enforce migration file is written into `data/migrations/` only now, because `db:migrate` applies
   everything pending (`data/migrate.ts:44`). Its preflight is a `raise exception` inside `up()` when blocking rows
   remain. Commit, `db:migrate`, push.
6. Wrap-up to the coordinator: Issue / Fix / Status, the commits, what ran in production, and any gap.

### What still needs Jason

Nothing. Jason added `Bash(npm run db:migrate)` and `Bash(npm run phase18:repair -- *)` to the project's
`.claude/settings.local.json` on 2026-12-13, because in auto mode the classifier had refused production writes even
after a yes in chat. If the wildcard rule is still refused, the slice stops and reports the exact command.

### Stop conditions (the only reasons a slice halts)

- A rehearsal or preflight fails and two correction rounds don't fix it.
- A permission prompt or classifier denial on a production write.
- Live data no longer matches this section (e.g. a new duplicate group with a Zoho conflict). Apply the default rules
  if they cover it; stop only if they don't.
- Any action that would write to Zoho outside the app's own tested flows.
