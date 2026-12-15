import Link from "next/link";

import { StatusBadge } from "@/components/orders/status-badge";
import type { CustomerEnquiryGroup } from "@/lib/customers/enquiry-groups";
import type { CustomerJobPaymentSummary, CustomerPaymentLine } from "@/lib/customers/payment-history";
import type { FulfilmentStatus } from "@/lib/db/schema";
import { enquiryDateRange } from "@/lib/leads/enquiries";
import { formatSgd } from "@/lib/money";
import { statusIndex } from "@/lib/status-flow";

type UngroupedJob = {
  id: string;
  display_id: string;
  current_status: FulfilmentStatus;
  price_quoted_cents: number;
  created_at: Date | string;
  is_draft: boolean;
  stage: "quote" | "order" | "declined";
};

type CustomerJobHistoryProps = {
  groups: readonly CustomerEnquiryGroup[];
  showLeadRefs: boolean;
  notSubmitted: readonly UngroupedJob[];
  unlinked: readonly UngroupedJob[];
  paymentSummaries: Readonly<Record<string, CustomerJobPaymentSummary>>;
};

type DisplayJob = {
  id: string;
  displayId: string;
  currentStatus: FulfilmentStatus;
  stage: "quote" | "order" | "declined";
  totalCents: number;
  declinedReason: string | null;
  createdAt: Date | string;
  notSubmitted: boolean;
};

const dateText = (value: Date | string) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(value));

const SG_PAYMENT_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  timeZone: "Asia/Singapore",
});

function formatPaymentDate(value: string): string {
  return SG_PAYMENT_DATE.format(new Date(`${value}T00:00:00+08:00`));
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function PaymentLine({ payment }: { payment: CustomerPaymentLine }) {
  const amountClasses = payment.voided ? "text-slate-400 line-through" : "text-slate-900";
  const labelClasses = payment.voided ? "text-slate-400 line-through" : "text-slate-700";
  return (
    <li>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className={`font-medium ${labelClasses}`}>{titleCase(payment.kind)}</span>
        <span className={`whitespace-nowrap tabular-nums ${amountClasses}`}>{formatSgd(payment.amountCents)}</span>
        {payment.stateLabel && payment.stateClassName ? (
          <span className={`rounded px-1.5 py-0.5 font-medium ${payment.stateClassName}`}>{payment.stateLabel}</span>
        ) : null}
        <span className={payment.voided ? "text-slate-400 line-through" : "text-slate-500"}>
          {formatPaymentDate(payment.receivedOn)} · {payment.sourceLabel}{payment.inFlight ? " · not counted" : ""}
        </span>
      </div>
      {payment.voided && payment.voidReason ? <div className="mt-0.5 text-slate-500">Voided: {payment.voidReason}</div> : null}
    </li>
  );
}

function PaymentHistory({ summary, status }: { summary: CustomerJobPaymentSummary; status: FulfilmentStatus }) {
  const installationIndex = statusIndex("installation_completed");
  const atOrAfterInstallation = statusIndex(status) >= installationIndex;
  const outstandingClassName = summary.outstandingCents > 0 && atOrAfterInstallation ? "text-red-700" : "text-slate-900";
  return (
    <div className="mt-2 rounded border border-slate-100 bg-slate-50 px-3 py-2 text-xs sm:max-w-2xl">
      <dl className="flex flex-wrap gap-x-4 gap-y-1">
        <div className="flex items-center gap-1.5">
          <dt className="text-slate-500">Paid</dt>
          <dd className="font-medium tabular-nums text-emerald-700">{formatSgd(summary.paidCents)}</dd>
        </div>
        <div className="flex items-center gap-1.5">
          <dt className="text-slate-500">Outstanding</dt>
          <dd className={`font-medium tabular-nums ${outstandingClassName}`}>{formatSgd(summary.outstandingCents)}</dd>
        </div>
      </dl>
      {summary.payments.length ? (
        <ul className="mt-2 space-y-1.5 border-t border-slate-200 pt-2">
          {summary.payments.map((payment, index) => (
            <PaymentLine key={`${payment.kind}-${payment.receivedOn}-${index}`} payment={payment}/>
          ))}
        </ul>
      ) : <p className="mt-2 border-t border-slate-200 pt-2 text-slate-500">No payments recorded yet.</p>}
    </div>
  );
}

function JobRow({ job, paymentSummary }: { job: DisplayJob; paymentSummary?: CustomerJobPaymentSummary }) {
  return (
    <li className="py-1.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={`/orders/${job.id}`} className="inline-flex min-h-11 items-center font-mono font-medium text-teal-700 hover:underline sm:min-h-0">{job.displayId}</Link>
        <StatusBadge status={job.currentStatus} declined={job.stage === "declined"} notSubmitted={job.notSubmitted}/>
        <span className="tabular-nums text-slate-700">{formatSgd(job.totalCents)}</span>
        {job.declinedReason ? <span className="text-xs text-slate-500">{job.declinedReason}</span> : null}
        <span className="text-xs text-slate-500">{dateText(job.createdAt)}</span>
      </div>
      {paymentSummary ? <PaymentHistory summary={paymentSummary} status={job.currentStatus}/> : null}
    </li>
  );
}

function displayGroupedJob(job: CustomerEnquiryGroup["jobs"][number]): DisplayJob {
  return {
    id: job.id,
    displayId: job.displayId,
    currentStatus: job.currentStatus as FulfilmentStatus,
    stage: job.stage as DisplayJob["stage"],
    totalCents: job.totalCents,
    declinedReason: job.declinedReason,
    createdAt: job.createdAt,
    notSubmitted: false,
  };
}

function displayUngroupedJob(job: UngroupedJob): DisplayJob {
  return {
    id: job.id,
    displayId: job.display_id,
    currentStatus: job.current_status,
    stage: job.stage,
    totalCents: job.price_quoted_cents,
    declinedReason: null,
    createdAt: job.created_at,
    notSubmitted: job.is_draft,
  };
}

export default function CustomerJobHistory({ groups, showLeadRefs, notSubmitted, unlinked, paymentSummaries }: CustomerJobHistoryProps) {
  const hasJobs = groups.some((group) => group.jobs.length > 0) || notSubmitted.length > 0 || unlinked.length > 0;
  const hasEarlierEnquiries = groups.some((group) => !group.current);
  const empty = !hasJobs && !hasEarlierEnquiries;
  return (
    <section aria-label="Quotes and orders" className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
      <h2 className="mb-3 font-semibold text-slate-900">Quotes and orders</h2>
      {empty ? <p className="text-sm text-slate-500">No quotes or orders yet.</p> : (
        <div className="space-y-4">
          {groups.map((group) => (
            <div key={`${group.leadId}-${group.cycle}`}>
              <h3 className="text-sm font-medium text-slate-700">
                {showLeadRefs ? `Lead ${group.leadRef} · ` : ""}Enquiry {group.cycle}
                {group.current ? " (current)" : ` · ${enquiryDateRange(group.from, group.to)}`}
                {group.outcome ? <span className="text-slate-500"> · {group.current ? group.outcome : `ended ${group.outcome}`}</span> : null}
              </h3>
              {group.jobs.length === 0 ? <p className="mt-1 text-sm text-slate-500">No quotes in this enquiry.</p> : (
                <ul className="mt-1 divide-y divide-slate-100">
                  {group.jobs.map((job) => {
                    const displayJob = displayGroupedJob(job);
                    return <JobRow key={job.id} job={displayJob} paymentSummary={displayJob.stage === "order" ? paymentSummaries[job.id] : undefined}/>;
                  })}
                </ul>
              )}
            </div>
          ))}
          {([["Not submitted", notSubmitted], ["Not linked to an enquiry", unlinked]] as const).map(([title, rows]) => rows.length ? (
            <div key={title}>
              <h3 className="text-sm font-medium text-slate-700">{title}</h3>
              <ul className="mt-1 divide-y divide-slate-100">
                {rows.map((job) => {
                  const displayJob = displayUngroupedJob(job);
                  return <JobRow key={job.id} job={displayJob} paymentSummary={!displayJob.notSubmitted && displayJob.stage === "order" ? paymentSummaries[job.id] : undefined}/>;
                })}
              </ul>
            </div>
          ) : null)}
        </div>
      )}
    </section>
  );
}
