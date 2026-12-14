"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { useRevealOnShow } from "@/components/customers/use-reveal-on-show";
import { DialogActionBar } from "@/components/forms/form-action-bar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { undeclineQuote } from "@/lib/actions/quote-decline";
import { UNDECLINE_CLOSED_LEAD_MESSAGE } from "@/lib/orders/decline";

const SG_DATE = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Singapore" });

// Phase 18 §C / UI item 7: slate banner under the order header on a declined
// job. Admins get Un-decline (a small dialog with an optional note). PM-B3: a
// quote from an earlier enquiry can be un-declined while the lead is open —
// the server carries it into the current enquiry; while the lead is closed
// the banner says what works instead (reopen first; the action still enforces).
export function DeclinedQuoteBanner({
  orderId,
  displayId,
  declinedAt,
  declinedByName,
  reason,
  note,
  canUndecline,
  earlierEnquiry,
  leadClosed = false,
}: {
  orderId: string;
  displayId: string;
  declinedAt: string;
  declinedByName: string | null;
  reason: string | null;
  note: string | null;
  canUndecline: boolean;
  earlierEnquiry: boolean;
  /** The lead is Won / Lost / Not Qualified. */
  leadClosed?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const errorRef = useRevealOnShow<HTMLDivElement>(error);

  function submit() {
    setError(null);
    start(async () => {
      try {
        const result = await undeclineQuote({ order_id: orderId, note: text });
        if (!result.ok) { setError(result.error); return; }
        toast.success(`Quote ${displayId} un-declined`);
        setOpen(false);
        router.refresh();
      } catch {
        setError("Could not un-decline the quote. Please try again.");
      }
    });
  }

  return (
    <div className="mb-6 flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700 sm:flex-row sm:items-center sm:justify-between">
      <p className="min-w-0 break-words">
        Declined {SG_DATE.format(new Date(declinedAt))}{declinedByName ? ` by ${declinedByName}` : ""}{reason ? ` — ${reason}.` : "."}
        {note ? ` ${note}` : ""}
      </p>
      {canUndecline ? (
        earlierEnquiry && leadClosed ? (
          <span className="shrink-0 text-xs text-slate-500">From an earlier enquiry — {UNDECLINE_CLOSED_LEAD_MESSAGE.charAt(0).toLowerCase()}{UNDECLINE_CLOSED_LEAD_MESSAGE.slice(1)}.</span>
        ) : (
          <>
            <button type="button" onClick={() => { setText(""); setError(null); setOpen(true); }}
              className="inline-flex min-h-11 shrink-0 items-center justify-center rounded border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 sm:min-h-0 sm:py-1.5 sm:text-sm">
              Un-decline
            </button>
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogContent className="sm:max-w-md [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7">
                <DialogHeader>
                  <DialogTitle>Un-decline quote {displayId}</DialogTitle>
                  <DialogDescription>
                    {earlierEnquiry
                      ? "This quote is from an earlier enquiry. It joins the lead's current enquiry, and the lead will follow it again."
                      : "The lead will follow this quote again."}
                  </DialogDescription>
                </DialogHeader>
                <form onSubmit={(event) => { event.preventDefault(); submit(); }} className="space-y-4">
                  <div>
                    <Label htmlFor="undecline-note" className="text-xs font-medium uppercase tracking-wide text-slate-500">Note (optional)</Label>
                    <Textarea id="undecline-note" value={text} onChange={(event) => setText(event.target.value)}
                      maxLength={2000} rows={3} className="mt-1 border-slate-200"/>
                  </div>
                  {error ? (
                    <div ref={errorRef} role="alert" tabIndex={-1} className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 outline-none">{error}</div>
                  ) : null}
                  <DialogActionBar className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-3 pt-1">
                    <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={pending} className="h-11 sm:h-8">Cancel</Button>
                    <Button type="submit" disabled={pending} className="bg-teal-600 hover:bg-teal-700 text-white h-11 sm:h-8">
                      {pending ? "Un-declining…" : "Un-decline"}
                    </Button>
                  </DialogActionBar>
                </form>
              </DialogContent>
            </Dialog>
          </>
        )
      ) : null}
    </div>
  );
}
