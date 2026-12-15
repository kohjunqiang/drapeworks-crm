"use client";

import Link from "next/link";

import { DeclineQuoteDialog } from "@/components/orders/decline-quote-dialog";
import type { QueueQuoteExpiryAction } from "@/lib/leads/queue-quote-expiry";

export function QueueQuoteExpiryNotice({ expiry, density }: { expiry: QueueQuoteExpiryAction; density: "card" | "row" }) {
  const card = density === "card";
  return <div className={`rounded-lg border border-amber-300 bg-amber-50 ${card ? "mt-3 p-3" : "mt-1 w-full p-2 text-xs"}`}>
    <div className="flex flex-col gap-2">
      <div className="min-w-0">
        <p className={`font-medium text-amber-950 ${card ? "text-sm" : "text-xs"}`}>{expiry.message}</p>
        <p className={`mt-0.5 text-amber-900 ${card ? "text-sm" : "text-xs"}`}>Valid until {expiry.validUntil ?? "—"}</p>
        {!expiry.canExtend && expiry.help ? <p className={`mt-0.5 text-amber-900 ${card ? "text-sm" : "text-xs"}`}>{expiry.help}.</p> : null}
      </div>
      <div className={`flex flex-wrap items-center gap-2 ${card ? "" : "gap-x-1 gap-y-0"}`}>
        {expiry.canExtend ? <Link href={`/orders/${expiry.jobId}?focus=expiry`} className={`inline-flex items-center rounded-lg bg-teal-600 font-medium text-white hover:bg-teal-700 ${card ? "min-h-11 px-3 text-sm" : "min-h-8 px-2 text-xs"}`}>Extend</Link> : null}
        {expiry.canDecline ? <DeclineQuoteDialog quotes={[{ id: expiry.jobId, displayId: expiry.displayId }]} variant="row"/> : null}
        {!expiry.canExtend && !expiry.canDecline ? <Link href={`/orders/${expiry.jobId}`} className={`inline-flex items-center font-medium text-teal-700 underline underline-offset-2 ${card ? "min-h-11 text-sm" : "min-h-8 text-xs"}`}>Open {expiry.displayId}</Link> : null}
      </div>
    </div>
  </div>;
}
