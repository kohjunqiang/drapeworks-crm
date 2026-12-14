"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { DialogActionBar } from "@/components/forms/form-action-bar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useRevealOnShow } from "@/components/customers/use-reveal-on-show";
import { getMarkAsWonContext, markLeadAsWon } from "@/lib/actions/leads";

type Context = Extract<Awaited<ReturnType<typeof getMarkAsWonContext>>, { ok: true }>;

// Phase 18 (C2): manual Won is for a deal closed outside the CRM. It never
// links an order — a quote's lead becomes Won when an admin records the
// deposit — and the action refuses while the current enquiry has a live job.
export function MarkAsWonDialog({
  leadId,
  leadName,
  onWon,
  beforeOpen,
}: {
  leadId: string;
  leadName?: string;
  onWon?: () => void | Promise<void>;
  // Runs before the dialog opens — callers with unsaved edits use it for the
  // existing discard-confirmation convention so a Won save can't silently
  // overwrite pending input.
  beforeOpen?: () => boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [context, setContext] = useState<Context | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const errorRef = useRevealOnShow<HTMLDivElement>(error);

  async function openDialog() {
    if (beforeOpen && !beforeOpen()) return;
    setOpen(true);
    setLoading(true);
    setError(null);
    setContext(null);
    try {
      const data = await getMarkAsWonContext(leadId);
      if (!data.ok) {
        toast.error(data.error);
        setOpen(false);
        return;
      }
      setContext(data);
    } catch {
      toast.error("Could not load the lead. Please try again.");
      setOpen(false);
    } finally {
      setLoading(false);
    }
  }

  function confirm() {
    if (!context) return;
    start(async () => {
      try {
        const result = await markLeadAsWon({
          lead_id: leadId,
          expected_updated_at: new Date(context.lead.updated_at).toISOString(),
        });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        toast.success("Lead marked Won");
        setOpen(false);
        await onWon?.();
        router.refresh();
      } catch {
        setError("Could not mark the lead Won. Please try again.");
      }
    });
  }

  const lead = context?.lead;
  const refusal = context?.refusal ?? null;
  const job = context?.followedJob ?? null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger type="button" onClick={event => { event.preventDefault(); openDialog(); }}
        className="inline-flex min-h-11 sm:min-h-9 items-center justify-center rounded-lg border border-teal-600 bg-white px-4 py-2 text-sm font-medium text-teal-700 hover:bg-teal-50">
        Mark Won
      </DialogTrigger>
      {/* 44px touch targets on phones: the scoped dialog-close selector
          enlarges the shared primitive's close button only inside this
          dialog, the rest carry h-11 until sm. */}
      <DialogContent className="sm:max-w-lg max-h-[85dvh] overflow-y-auto [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7 md:scroll-pb-24">
        <DialogHeader>
          <DialogTitle>Mark Won</DialogTitle>
          <DialogDescription>
            {lead?.name ?? leadName ?? "This lead"} — for a deal closed outside the CRM. No order is linked; a quote&apos;s lead becomes Won when an admin records its deposit.
          </DialogDescription>
        </DialogHeader>

        {loading ? <p className="text-sm text-slate-500">Loading lead…</p> : null}
        {!loading && lead ? (
          // The portal moves the DOM out of the parent lead form, but React
          // still bubbles synthetic events through the component tree.
          <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); confirm(); }}
            onChange={event => event.stopPropagation()} className="space-y-4">
            {lead.funnel_stage === "Won" ? (
              <p className="text-sm text-slate-600">This lead is already marked Won.</p>
            ) : refusal ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="alert">
                <p>{refusal}</p>
                {job ? <Link href={`/orders/${job.id}`} className="mt-1 inline-flex min-h-11 items-center font-medium underline sm:min-h-0">Open {job.kind} {job.displayId}</Link> : null}
              </div>
            ) : null}
            {error ? (
              <div ref={errorRef} role="alert" tabIndex={-1} className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 outline-none">{error}</div>
            ) : null}
            <DialogActionBar className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-3 pt-1">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={pending} className="h-11 sm:h-8">Cancel</Button>
              {lead.funnel_stage !== "Won" && !refusal ? (
                <Button type="submit" disabled={pending} className="bg-teal-600 hover:bg-teal-700 text-white h-11 sm:h-8">
                  {pending ? "Marking Won…" : "Mark Won"}
                </Button>
              ) : null}
            </DialogActionBar>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
