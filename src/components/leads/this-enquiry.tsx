"use client";

import Link from "next/link";

import { DeclineQuoteDialog } from "@/components/orders/decline-quote-dialog";
import { ExpiredChip } from "@/components/orders/orders-table";
import { StatusBadge } from "@/components/orders/status-badge";
import type { FulfilmentStatus } from "@/lib/db/schema";
import { formatSGD } from "@/lib/money";

export type EnquiryJobRow = {
  id: string;
  displayId: string;
  stage: string;
  currentStatus: FulfilmentStatus;
  totalCents: number;
  sentAt: string | null;
  validUntil: string | null;
  expired: boolean;
  canDecline: boolean;
  canExtend: boolean;
  /** A linked or in-flight Zoho invoice: no Extend (ask an admin). */
  invoiced: boolean;
  /** PM 2: an expired quote this viewer cannot Extend — who can act. */
  expiredHelp?: string | null;
};

const shortDate = (value: string) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" })
  .format(new Date(`${value}T00:00:00Z`));

// Phase 18 §B / UI item 8: the current enquiry's jobs, above Log update.
// Stacked rows: id link, badge, total, sent / valid until, Decline / Extend.
export function ThisEnquiry({
  jobs,
  estimatedValueCents,
  sentQuotesCents,
}: {
  jobs: EnquiryJobRow[];
  estimatedValueCents: number | null;
  sentQuotesCents: number | null;
}) {
  return (
    <section aria-label="This enquiry" className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6">
      <h2 className="mb-3 font-semibold">This enquiry</h2>
      {jobs.length === 0 ? (
        <p className="text-sm text-slate-600">
          No quote yet · {estimatedValueCents != null ? `Estimated value ${formatSGD(estimatedValueCents)}` : "Estimated value not set"}
        </p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {jobs.map((job) => (
            <li key={job.id} className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                <Link href={`/orders/${job.id}`} className="inline-flex min-h-11 items-center font-mono font-medium text-teal-700 underline underline-offset-2 sm:min-h-0">{job.displayId}</Link>
                <StatusBadge status={job.currentStatus} declined={job.stage === "declined"} />
                <span className="tabular-nums text-slate-700">{formatSGD(job.totalCents)}</span>
                {job.stage === "quote" ? (
                  <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                    {job.sentAt ? `Sent ${shortDate(job.sentAt)}` : "Not sent"}
                    {job.validUntil ? ` · Valid until ${shortDate(job.validUntil)}` : null}
                    {job.expired ? <ExpiredChip /> : null}
                  </span>
                ) : null}
              </div>
              {job.stage === "quote" && (job.canDecline || job.canExtend || job.expiredHelp) ? (
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  {job.canExtend ? (
                    <Link href={`/orders/${job.id}?focus=expiry`} className="inline-flex min-h-11 items-center px-2 text-xs font-medium text-teal-700 hover:text-teal-900 sm:min-h-0 sm:py-1">Extend</Link>
                  ) : job.expiredHelp ? (
                    <span className="text-xs text-slate-500">{job.expiredHelp}</span>
                  ) : null}
                  {job.canDecline ? <DeclineQuoteDialog quotes={[{ id: job.id, displayId: job.displayId }]} variant="row" /> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {sentQuotesCents != null ? (
        <p className="mt-2 text-xs text-slate-500">Priority and pipeline use the current quotes ({formatSGD(sentQuotesCents)}).</p>
      ) : null}
    </section>
  );
}
