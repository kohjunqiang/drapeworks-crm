import { calculatePipelineValues } from "@/lib/leads/financial-values";
import { loadClosureMonths, loadFinancialValues } from "@/lib/leads/financial-values-query";
import { PRIORITY_CLASSES } from "@/lib/leads/priority";
import Link from "next/link";
import { parseLeadSort, sortLeadRows, type LeadSort } from "@/lib/leads/workspace-sort";
import { LeadFilterToolbar } from "@/components/leads/filter-toolbar";
import { LeadWorkspaceSort, LeadWorkspaceViews } from "@/components/leads/workspace-views";
import { ACTION_FILTERS, ACTIVE_QUEUE_EXCLUDED_STAGES, DUE_FILTERS, currentLeadWorkspacePreset, leadWorkspaceHref, resolveLeadWorkspaceParams, resolveWorkspaceOwner, selectedFilterValues, workspaceFilterChips, workspaceQueryKey, validFilterDate } from "@/lib/leads/workspace-filters";
import { deriveActionRequired, deriveDueStatus } from "@/lib/leads/funnel-engine";
import { leadFollowUpLabel, loadLastCompletedAppointments } from "@/lib/leads/follow-up";
import { loadPastCustomers } from "@/lib/customers/past-customer";
import { followedJobFor, jobBand, loadCurrentCycleJobsByLead } from "@/lib/leads/job-band";
import { leadValueCents, loadCurrentQuotesByLead, loadQuoteValidDaysDefault } from "@/lib/leads/current-quotes";
import { queueQuoteExpiryAction, queueQuoteExpiryCandidate, type QueueQuoteExpiryAction, type QueueQuoteExpiryCandidate } from "@/lib/leads/queue-quote-expiry";
import { loadInvoiceFlags } from "@/lib/orders/extend";
import { withLeadValue } from "@/lib/leads/priority";
import { todayInSingapore, toSgDate, type SgDate } from "@/lib/leads/sg-date";
import { sql } from "kysely";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { CONTACT_CHANNELS, FUNNEL_STAGES, LEAD_SOURCES, LEAD_STATUSES, LEAD_DIRECTIONS, LEAD_OUTCOMES, PRIMARY_PRODUCTS } from "@/lib/leads/funnel-types";
import { LeadBatchProvider } from "@/components/leads/batch-edit-context";
import { LeadBatchToolbar } from "@/components/leads/batch-edit-toolbar";
import { BatchLeadCard } from "@/components/leads/batch-lead-card";
import { EditableLeadRow } from "@/components/leads/editable-lead-row";
import { RemarkEditingProvider } from "@/components/leads/remark-cell";
import { LeadBulkCardSelectionControls, LeadBulkSelectAllCheckbox } from "@/components/leads/bulk-selection";
import { BulkLeadBar } from "@/components/leads/bulk-bar";
import { LeadRowFeedbackProvider } from "@/components/leads/lead-row-feedback";
import { LeadAnalyticsView } from "@/components/leads/analytics-view";
import { APPOINTMENT_TRACKING_STARTED_AT, analyticsMonthWindow, calculateLeadAnalytics, calculatePeriodActivity, inclusiveCalendarDays } from "@/lib/leads/analytics";

export const dynamic = "force-dynamic";
export const metadata = { title: "Leads — Drapeworks CRM" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireRole(["consultant", "admin"]);
  const p = resolveLeadWorkspaceParams(await searchParams);
  const { view } = p;
  const today = todayInSingapore();
  const sort = parseLeadSort(p.sort ?? (view === "all" ? "priority" : "due"));
  const sortDirection = sort === "priority" ? "desc" : sort === "initiated" ? (p.sort === "initiated" && p.order === "asc" ? "asc" : "desc") : p.order === "desc" ? "desc" : "asc";
  const actionFor = (row: { funnel_stage: Parameters<typeof deriveActionRequired>[0]["funnel_stage"]; last_outcome: Parameters<typeof deriveActionRequired>[0]["last_outcome"]; next_action_date_text: string | null }) => deriveActionRequired({ ...row, next_action_date: row.next_action_date_text as SgDate | null }, today);
  const mine = view === "work" && p.owner === "me";
  const workspaceViews = <LeadWorkspaceViews preset={currentLeadWorkspacePreset(p)} view={view} mine={mine}/>;
  if (view === "analytics") {
    const allTime = p.month === "all";
    const window = analyticsMonthWindow(allTime ? undefined : p.month, today);
    const now = new Date();
    const availableMonthRows = await db.selectFrom("leads")
      .select(sql<string>`to_char(first_initiated_at at time zone 'Asia/Singapore', 'YYYY-MM')`.as("month"))
      .where(liveLeadSql())
      .where("first_initiated_at", "is not", null)
      .distinct()
      .orderBy("month", "desc")
      .execute();
    const [closureMonths, financialValues] = await Promise.all([loadClosureMonths(now), loadFinancialValues({ ...(allTime ? {} : { start: window.start, end: window.end }), now })]);
    const availableMonths = [...new Set([today.slice(0, 7), ...availableMonthRows.map(row => row.month), ...closureMonths.map(row => row.month)])].sort().reverse();
    // Phase 18D: the customer is the lead's identity; leads.name is retiring.
    let cohortQuery = db.selectFrom("leads")
      .innerJoin("customers", "customers.id", "leads.customer_id")
      .select(["leads.id", "customers.name as name", "lead_ref", "funnel_stage", "lead_status", "primary_product", "first_initiated_at"])
      .where(liveLeadSql())
      .where("first_initiated_at", "is not", null);
    if (!allTime) cohortQuery = cohortQuery.where("first_initiated_at", ">=", window.start).where("first_initiated_at", "<", window.end);
    const cohortLeads = await cohortQuery.execute();
    const cohortIds = cohortLeads.map(lead => lead.id);
    const [appointmentEvents, stageEvents, periodAppointmentEvents, periodStageEvents] = await Promise.all([
      db.selectFrom("appointment_events")
        .select(["id", "lead_id", "event_type", "occurred_at", "is_backfilled"])
        .$if(cohortIds.length > 0, query => query.where("lead_id", "in", cohortIds))
        .$if(cohortIds.length === 0, query => query.where(sql<boolean>`false`))
        .where("occurred_at", ">=", APPOINTMENT_TRACKING_STARTED_AT)
        .execute(),
      db.selectFrom("lead_stage_events")
        .select(["lead_id", "to_stage", "changed_at"])
        .$if(cohortIds.length > 0, query => query.where("lead_id", "in", cohortIds))
        .$if(cohortIds.length === 0, query => query.where(sql<boolean>`false`))
        .where("to_stage", "in", ["Attend Appointment", "Won"])
        // Only real stage moves count: reopened/merged audit rows never do.
        .where("lead_stage_events.kind", "=", "stage")
        .where("counts_as_appointment_conversion", "=", true)
        .where(eb => eb.or([eb("lead_stage_events.source", "=", "user"), eb("lead_stage_events.changed_by", "is not", null)]))
        .where("changed_at", ">=", APPOINTMENT_TRACKING_STARTED_AT)
        .execute(),
      db.selectFrom("appointment_events")
        .innerJoin("leads", "leads.id", "appointment_events.lead_id")
        .select(["appointment_events.id", "appointment_events.lead_id", "event_type", "occurred_at", "is_backfilled"])
        .where(liveLeadSql())
        .where("occurred_at", ">=", allTime ? APPOINTMENT_TRACKING_STARTED_AT : window.start)
        .$if(!allTime, query => query.where("occurred_at", "<", window.end))
        .execute(),
      db.selectFrom("lead_stage_events")
        .innerJoin("leads", "leads.id", "lead_stage_events.lead_id")
        .select(["lead_stage_events.lead_id", "to_stage", "changed_at"])
        .where(liveLeadSql())
        .where("to_stage", "in", ["Attend Appointment", "Won"])
        // Only real stage moves count: reopened/merged audit rows never do.
        .where("lead_stage_events.kind", "=", "stage")
        .where("counts_as_appointment_conversion", "=", true)
        .where(eb => eb.or([eb("lead_stage_events.source", "=", "user"), eb("lead_stage_events.changed_by", "is not", null)]))
        .where("changed_at", ">=", allTime ? APPOINTMENT_TRACKING_STARTED_AT : window.start)
        .$if(!allTime, query => query.where("changed_at", "<", window.end))
        .execute(),
    ]);
    const earliestInitiated = cohortLeads.reduce<Date | null>((earliest, lead) => !earliest || lead.first_initiated_at! < earliest ? lead.first_initiated_at! : earliest, null);
    const elapsedDays = allTime ? inclusiveCalendarDays(earliestInitiated ? toSgDate(new Date(earliestInitiated)) : null, today) : window.elapsedDays;
    const metrics = calculateLeadAnalytics(cohortLeads, appointmentEvents, stageEvents, elapsedDays);
    const activity = calculatePeriodActivity(periodAppointmentEvents, periodStageEvents);
    return <main className="mx-auto max-w-[1880px] px-4 py-6 sm:px-6 sm:py-8">
      {workspaceViews}
      <LeadAnalyticsView financialValues={financialValues} metrics={metrics} activity={activity} period={allTime ? "all" : window.month} availableMonths={availableMonths} elapsedDays={elapsedDays} daysInPeriod={allTime ? elapsedDays : window.daysInMonth} asOf={today}/>
    </main>;
  }
  // Phase 18D: name and mobile are the customer's; the commercial score,
  // total and class are computed by withLeadValue below, never selected.
  const displayedOwner = sql<string>`coalesce(leads.assigned_consultant_id, leads.owner_id)`;
  const filterOwners = await db.selectFrom("profiles")
    .select(["id", "full_name", "is_active", "role"])
    .where(eb => eb.or([
      eb("profiles.role", "in", ["consultant", "admin"]),
      eb.exists(eb.selectFrom("leads").select("leads.id").where(liveLeadSql()).where(displayedOwner, "=", eb.ref("profiles.id"))),
    ]))
    .orderBy("full_name")
    .execute();
  const consultants = filterOwners.filter(person => person.is_active && (person.role === "consultant" || person.role === "admin"));
  const owner = resolveWorkspaceOwner(p.owner, session.user.id, filterOwners);
  let q = db.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .leftJoin("profiles as consultant", join => join.onRef("consultant.id", "=", displayedOwner))
    .select(["leads.id", "leads.created_at", "first_initiated_at", "last_contact_at", "inbound_outbound", "lead_ref", "customers.name as name", "customers.mobile as mobile", "development", "funnel_stage", "lead_status", "last_outcome", "unanswered_followups", "contact_channel", "source", "primary_product", "estimated_value_cents", "leads.cycle", "renovation_buying_stage", "engagement_quality", "readiness_score", "engagement_quality_score", "assigned_consultant_id", "owner_id", "action_detail", "closure_reason", "consultant.full_name as consultant_name", "leads.updated_at", sql<string>`leads.updated_at::text`.as("updated_at_text"), sql<string | null>`next_action_date::text`.as("next_action_date_text"), sql<string | null>`move_in_date::text`.as("move_in_date_text")])
    .where(liveLeadSql());
  if (view === "work") q = q.where("funnel_stage", "not in", [...ACTIVE_QUEUE_EXCLUDED_STAGES]);
  if (owner === "unassigned") q = q.where("assigned_consultant_id", "is", null).where("owner_id", "is", null);
  else if (owner) q = q.where(displayedOwner, "=", owner);
  if (p.q?.trim()) q = q.where(eb => eb.or([eb("customers.name", "ilike", `%${p.q}%`), eb("customers.mobile", "ilike", `%${p.q}%`), eb("development", "ilike", `%${p.q}%`), eb("lead_ref", "ilike", `%${p.q}%`)]));
  const selectedStages = selectedFilterValues(p.stage, FUNNEL_STAGES);
  if (selectedStages.length) q = q.where("funnel_stage", "in", selectedStages as (typeof FUNNEL_STAGES)[number][]);
  if (LEAD_STATUSES.includes(p.status as never)) q = q.where("lead_status", "=", p.status as never);
  if (CONTACT_CHANNELS.includes(p.channel as never)) q = q.where("contact_channel", "=", p.channel as never);
  if (LEAD_SOURCES.includes(p.source as never)) q = q.where("source", "=", p.source as never);
  if (PRIMARY_PRODUCTS.includes(p.product as never)) q = q.where("primary_product", "=", p.product as never);
  if (LEAD_DIRECTIONS.includes(p.direction as never)) q = q.where("inbound_outbound", "=", p.direction as never);
  if (LEAD_OUTCOMES.includes(p.outcome as never)) q = q.where("last_outcome", "=", p.outcome as never);
  if (p.detail?.trim()) q = q.where("action_detail", "ilike", `%${p.detail.trim()}%`);
  for (const [key, column] of [["created", "leads.created_at"], ["initiated", "first_initiated_at"], ["contact", "last_contact_at"], ["next", "next_action_date"]] as const) {
    const dateColumn = key === "next" ? sql<string>`${sql.ref(column)}::text` : sql<string>`(${sql.ref(column)} at time zone 'Asia/Singapore')::date::text`;
    if (validFilterDate(p[`${key}_from`])) q = q.where(dateColumn, ">=", p[`${key}_from`]!);
    if (validFilterDate(p[`${key}_to`])) q = q.where(dateColumn, "<=", p[`${key}_to`]!);
  }
  if (p.needs_review === "1") q = q.where("move_in_date", "is", null).where(sql<boolean>`exists(select 1 from lead_legacy_import x where x.lead_id=leads.id and x.buying_readiness is not null)`);
  // Derived action/due filters must be applied before counts and pagination.
  // Sort the complete SQL-filtered set before pagination, including initiation dates.
  const filterAction = ACTION_FILTERS.includes(p.action as never);
  const filterDue = DUE_FILTERS.includes(p.due as never);
  // Phase 18 §E: priority and pipeline use the current enquiry's live sent
  // quotes (else the estimated value), re-scored with the frozen policy.
  const baseRows = await q.orderBy("leads.created_at", "desc").orderBy("leads.id", "desc").execute();
  const validDays = await loadQuoteValidDaysDefault(db);
  const quotesByLead = await loadCurrentQuotesByLead(db, baseRows.map(row => row.id), validDays);
  const expiryCandidates = new Map<string, QueueQuoteExpiryCandidate>();
  const valuedRows = baseRows.map(row => {
    const quotes = quotesByLead.get(row.id) ?? [];
    const valued = withLeadValue(row, leadValueCents(quotes, row.estimated_value_cents), quotes.some(quote => quote.status === "sent"));
    if (view === "work") {
      const candidate = queueQuoteExpiryCandidate({
        funnel_stage: row.funnel_stage,
        last_outcome: row.last_outcome,
        next_action_date: row.next_action_date_text as SgDate | null,
        unanswered_followups: row.unanswered_followups,
        move_in_date: row.move_in_date_text as SgDate | null,
        quotation_sent_at: null,
        quote_valid_days: validDays,
        assigned_consultant_id: row.assigned_consultant_id,
        owner_id: row.owner_id,
      }, quotes, validDays, today);
      if (candidate) expiryCandidates.set(row.id, candidate);
    }
    return valued;
  });
  const derivedRows = valuedRows.filter(row => {
    const action = actionFor(row);
    return (!selectedFilterValues(p.priority, PRIORITY_CLASSES).length || selectedFilterValues(p.priority, PRIORITY_CLASSES).includes(row.priority_class ?? "Pending")) && (!filterAction || action === p.action) && (!filterDue || deriveDueStatus(action, row.next_action_date_text, today) === p.due);
  });
  const sortedRows = sortLeadRows(derivedRows, sort, sortDirection, row => deriveDueStatus(actionFor(row), row.next_action_date_text, today));
  const createdLeadIndex = p.created ? sortedRows.findIndex(row => row.id === p.created) : -1;
  const orderedRows = view === "all" && createdLeadIndex > 0
    ? [sortedRows[createdLeadIndex], ...sortedRows.slice(0, createdLeadIndex), ...sortedRows.slice(createdLeadIndex + 1)]
    : sortedRows;
  const total = derivedRows.length;
  const statusCounts = LEAD_STATUSES.map(lead_status => ({ lead_status, count: derivedRows.filter(row => row.lead_status === lead_status).length }));
  const countStatus = (status: string) => statusCounts.find(row => row.lead_status === status)?.count ?? 0;
  const activeCount = countStatus("Active");
  const unresponsiveCount = countStatus("Unresponsive");
  const closedCount = total - activeCount - unresponsiveCount;
  const pipeline = calculatePipelineValues(derivedRows.map(row => ({ funnel_stage: row.funnel_stage, lead_status: row.lead_status, value_cents: row.priority_value_cents })));
  const money = (value: number) => new Intl.NumberFormat("en-SG", { style: "currency", currency: "SGD", currencyDisplay: "code" }).format(value / 100);
  const requestedPageSize = Number.parseInt(p.pageSize ?? "25", 10);
  const pageSize = [10, 25, 50].includes(requestedPageSize) ? requestedPageSize : 25;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const requestedPage = Number.parseInt(p.page ?? "1", 10);
  const page = Math.min(Math.max(Number.isFinite(requestedPage) ? requestedPage : 1, 1), pageCount);
  const rows = orderedRows.slice((page - 1) * pageSize, page * pageSize).map(row => ({ ...row, created_date_text: toSgDate(new Date(row.created_at)), initiated_date_text: row.first_initiated_at ? toSgDate(new Date(row.first_initiated_at)) : null, last_contact_date_text: row.last_contact_at ? toSgDate(new Date(row.last_contact_at)) : null }));
  const visibleExpiries = rows.flatMap(row => {
    const candidate = expiryCandidates.get(row.id);
    return candidate ? [{ leadId: row.id, candidate }] : [];
  });
  const visibleIds = rows.map(row => row.id);
  const [expiryInvoiceFlags, lastCompletedAppointments, pastCustomers, jobsByLead] = await Promise.all([
    loadInvoiceFlags(db, visibleExpiries.map(item => item.candidate.jobId)),
    loadLastCompletedAppointments(db, visibleIds),
    loadPastCustomers(db, visibleIds),
    loadCurrentCycleJobsByLead(db, visibleIds),
  ]);
  const followedJobs = new Map(rows.map(row => [row.id, followedJobFor(jobBand(jobsByLead.get(row.id) ?? []))]));
  const ownerNames = new Map(filterOwners.map(person => [person.id, person.full_name ?? "Unnamed"]));
  const ownerNameFor = (row: { assigned_consultant_id: string | null; owner_id: string | null; consultant_name: string | null }) => {
    const id = row.assigned_consultant_id ?? row.owner_id;
    return id ? row.consultant_name ?? ownerNames.get(id) ?? "Unnamed" : "Unassigned";
  };
  const quoteExpiryByLead = new Map<string, QueueQuoteExpiryAction>(visibleExpiries.map(({ leadId, candidate }): [string, QueueQuoteExpiryAction] => [leadId, queueQuoteExpiryAction(
    candidate,
    { role: session.profile.role, userId: session.user.id },
    expiryInvoiceFlags.get(candidate.jobId),
    candidate.consultantId ? ownerNames.get(candidate.consultantId) ?? null : null,
  )]));
  // One grouped lookup of last attended consultation per visible lead — the
  // follow-up label counts Singapore days from that appointment.
  const followUpLabelFor = (row: { id: string; funnel_stage: string }) => leadFollowUpLabel({ funnelStage: row.funnel_stage, isArchived: false, lastCompletedAt: lastCompletedAppointments.get(row.id) ?? null, today });
  const pageHref = (nextPage: number) => leadWorkspaceHref(p, { page: String(nextPage) });
  const pageSizeHref = (size: number) => leadWorkspaceHref(p, { page: undefined, pageSize: String(size) });
  const sortHref = (key: LeadSort, direction?: "asc" | "desc") => {
    const order = direction ?? (key === "priority" ? "desc" : sort === key ? sortDirection === "asc" ? "desc" : "asc" : key === "initiated" ? "desc" : "asc");
    return leadWorkspaceHref(p, { page: undefined, sort: key, order });
  };
  const sortOptions = ([
    ["due", "asc", "Due · urgent first"], ["due", "desc", "Due · least urgent"],
    ["priority", "desc", "Priority · highest first"], ["next", "asc", "Next date · earliest"],
    ["next", "desc", "Next date · latest"], ["initiated", "desc", "Initiated · latest"], ["initiated", "asc", "Initiated · earliest"],
  ] as const).map(([key, direction, label]) => ({ href: sortHref(key, direction), label }));
  const sortDirectionAria = sortDirection === "asc" ? "ascending" : "descending";
  const sortLink = (key: LeadSort, label: string, ariaLabel: string) => <Link href={sortHref(key)} aria-label={ariaLabel}
    className={`inline-flex items-center gap-0.5 rounded hover:text-teal-700 focus-visible:outline-2 focus-visible:outline-teal-600 ${sort === key ? "text-teal-800" : ""}`}>
    {label}<span aria-hidden="true">{sort === key ? sortDirection === "asc" ? "↑" : "↓" : "↕"}</span>
  </Link>;
  const bulkScopeKey = workspaceQueryKey({ ...p, page: String(page), pageSize: String(pageSize), sort, order: sortDirection });
  const bulkTargets = rows.map(row => ({
    id: row.id, name: row.name, lead_ref: row.lead_ref,
    expected_updated_at: row.updated_at_text, grid_updated_at: row.updated_at.toISOString(),
  }));
  const hasFilters = mine || workspaceFilterChips(p, filterOwners).length > 0;
  const canArchive = session.profile.role === "consultant" || session.profile.role === "admin";
  const matching = <span><strong className="text-slate-900">{total}</strong> matching</span>;
  const pipelineValue = <span className="font-semibold text-teal-700">{money(pipeline.totalCents)} pipeline</span>;
  const extraMetrics = <>
    <span><strong className="text-slate-900">{activeCount}</strong> active</span>
    <span><strong className="text-slate-900">{unresponsiveCount}</strong> unresponsive</span>
    <span><strong className="text-slate-900">{closedCount}</strong> closed</span>
    <span>Pre-appt {money(pipeline.preAppointmentCents)}</span>
    <span>Post-appt {money(pipeline.postAppointmentCents)}</span>
  </>;
  return <main data-lead-workspace className="mx-auto max-w-[1880px] px-3.5 pb-36 pt-3 min-[761px]:px-6 min-[761px]:pb-40 min-[761px]:pt-6">
    <LeadBatchProvider key={session.user.id} currentPage={page} actorId={session.user.id} targets={bulkTargets} scopeKey={bulkScopeKey}>
    {workspaceViews}
    <LeadFilterToolbar params={p} pageSize={pageSize} owners={filterOwners} viewerName={session.profile.full_name}/>
    <section aria-label="Lead metrics" className="mb-3 text-xs tabular-nums text-slate-600">
      <div className="hidden flex-wrap items-baseline gap-x-3 gap-y-1 min-[761px]:flex">{matching}{extraMetrics}{pipelineValue}</div>
      <details className="min-[761px]:hidden">
        <summary className="min-h-8 cursor-pointer py-1.5">{matching} · {pipelineValue}</summary>
        <div className="flex flex-wrap gap-x-3 gap-y-1 py-1">{extraMetrics}</div>
      </details>
    </section>
    <LeadRowFeedbackProvider scope={{ params: p, owner, today }} visibleLeadIds={visibleIds}>
    <RemarkEditingProvider>
    <LeadBatchToolbar consultants={consultants}/>
    <h2 id="lead-results-heading" tabIndex={-1} className="sr-only focus:not-sr-only">{total} matching leads</h2>
    {!rows.length && <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center">
      <p className="font-medium text-slate-700">{hasFilters ? "No leads match these filters" : "No leads in this view"}</p>
      {hasFilters && <Link href={leadWorkspaceHref({ view }, { pageSize: String(pageSize) })} className="mt-2 inline-flex text-sm font-medium text-teal-700 underline">Clear filters</Link>}
    </div>}
    {rows.length > 0 && <>
      <div data-card-results className="min-[1100px]:hidden">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <LeadBulkCardSelectionControls/>
          <LeadWorkspaceSort value={sortHref(sort, sortDirection)} options={sortOptions}/>
        </div>
        <div className="grid gap-2 min-[761px]:grid-cols-2">
          {rows.map(row => <BatchLeadCard key={row.id} lead={row} consultants={consultants} ownerName={ownerNameFor(row)}
            actionLabel={actionFor(row)} dueLabel={deriveDueStatus(actionFor(row), row.next_action_date_text, today)}
            followUpLabel={followUpLabelFor(row)} quoteExpiry={quoteExpiryByLead.get(row.id) ?? null}
            pastCustomerId={pastCustomers.get(row.id)} followedJob={followedJobs.get(row.id)} today={today} canArchive={canArchive}/>)}
        </div>
      </div>
      <div data-table-results role="region" aria-label="Leads table" className="hidden rounded-xl border border-slate-200 bg-white shadow-sm min-[1100px]:block">
        <table className="w-full table-fixed text-xs">
          <caption className="sr-only">Matching leads</caption>
          <colgroup>{[4.5, 14, 12.5, 17, 11, 9, 7, 15, 10].map((width, index) => <col key={index} style={{ width: width + "%" }}/>)}</colgroup>
          <thead className="bg-slate-50 text-left text-[11px] text-slate-600">
            <tr className="border-b border-slate-200">
              <th scope="col" className="px-1"><LeadBulkSelectAllCheckbox/></th>
              <th scope="col" className="px-2 py-2 font-semibold" aria-sort={sort === "initiated" ? sortDirectionAria : undefined}>
                <span>Customer</span> <span className="ml-1 whitespace-nowrap font-medium">{sortLink("initiated", "Initiated", "Sort by initiated date")}</span>
              </th>
              <th scope="col" className="px-2 py-2 font-semibold">Stage</th>
              <th scope="col" className="px-2 py-2 font-semibold" aria-sort={sort === "next" || sort === "due" ? sortDirectionAria : undefined}>
                <span>Next step</span> <span className="ml-0.5 inline-flex gap-1 whitespace-nowrap font-medium">{sortLink("next", "Date", "Sort by next action date")}{sortLink("due", "Due", "Sort by due status")}</span>
              </th>
              <th scope="col" className="px-2 py-2 font-semibold">Outcome</th>
              <th scope="col" className="px-2 py-2 font-semibold">Owner</th>
              <th scope="col" className="px-2 py-2 font-semibold" aria-sort={sort === "priority" ? sortDirectionAria : undefined}>{sortLink("priority", "Priority", "Sort by priority score")}</th>
              <th scope="col" className="px-2 py-2 font-semibold">Remark</th>
              <th scope="col" className="px-2 py-2 text-right font-semibold">Actions</th>
            </tr>
          </thead>
          <tbody>{rows.map(row => <EditableLeadRow key={row.id} lead={row} consultants={consultants} variant="all" ownerName={ownerNameFor(row)}
            actionLabel={actionFor(row)} dueLabel={deriveDueStatus(actionFor(row), row.next_action_date_text, today)} followUpLabel={followUpLabelFor(row)}
            quoteExpiry={quoteExpiryByLead.get(row.id) ?? null} pastCustomerId={pastCustomers.get(row.id)} followedJob={followedJobs.get(row.id)} today={today} canArchive={canArchive}/>)}</tbody>
        </table>
      </div>
    </>}
    <nav aria-label="Leads pagination" className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><p className="text-sm text-slate-500">Showing {total === 0 ? 0 : (page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total}</p><div className="flex flex-wrap items-center justify-end gap-1"><div className="flex items-center gap-1 text-xs text-slate-500"><span className="mr-1">Rows</span>{[10,25,50].map(size => <Link key={size} href={pageSizeHref(size)} className={`rounded-md px-2 py-1.5 font-medium ${pageSize === size ? "bg-slate-900 text-white" : "hover:bg-slate-100"}`}>{size}</Link>)}</div><Link aria-disabled={page === 1} tabIndex={page === 1 ? -1 : undefined} className={`inline-flex h-9 items-center justify-center rounded-lg border px-3 text-sm font-medium ${page === 1 ? "pointer-events-none border-slate-200 text-slate-300" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"}`} href={pageHref(Math.max(1, page - 1))}>Previous</Link><span className="min-w-20 text-center text-sm text-slate-600">Page {page} of {pageCount}</span><Link aria-disabled={page === pageCount} tabIndex={page === pageCount ? -1 : undefined} className={`inline-flex h-9 items-center justify-center rounded-lg border px-3 text-sm font-medium ${page === pageCount ? "pointer-events-none border-slate-200 text-slate-300" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"}`} href={pageHref(Math.min(pageCount, page + 1))}>Next</Link></div></nav>
    <BulkLeadBar key={session.user.id} actorId={session.user.id}/>
    </RemarkEditingProvider>
    </LeadRowFeedbackProvider>
    </LeadBatchProvider>
  </main>;
}
