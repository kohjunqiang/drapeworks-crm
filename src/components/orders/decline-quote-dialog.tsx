"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";

import { useRevealOnShow } from "@/components/customers/use-reveal-on-show";
import { DialogActionBar } from "@/components/forms/form-action-bar";
import { AppSelect } from "@/components/ui/app-select";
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
import { declineQuote, getDeclineQuoteContext, type DeclineContext } from "@/lib/actions/quote-decline";
import { CLOSURE_REASONS } from "@/lib/leads/funnel-types";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";
const REASON_OPTIONS = CLOSURE_REASONS.map((reason) => ({ value: reason, label: reason }));

type Quote = { id: string; displayId: string };
type Loaded = Extract<DeclineContext, { ok: true }>;

// Phase 18 §C / UI item 6: modelled on MarkAsWonDialog (DialogActionBar,
// h-11 sm:h-8 buttons, 44px close on phones). The consequence line comes from
// the server. With several live quotes (Accept on customer-declined) the
// dialog first asks which quote the customer declined (UI disposition E).
export function DeclineQuoteDialog({
  quotes,
  variant = "header",
  open: controlledOpen,
  onOpenChange,
  onDeclined,
  initialReason = "",
}: {
  quotes: Quote[];
  /**
   * header: red outline like Delete; row: compact text link; banner: a
   * full-size red outline button beside a banner's teal action (S5);
   * none: no trigger (controlled).
   */
  variant?: "header" | "row" | "banner" | "none";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onDeclined?: () => void;
  /** Prefills the reason (e.g. the closure reason picked on a recommendation). */
  initialReason?: string;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <>
      {variant === "header" ? (
        <button type="button" onClick={() => setOpen(true)}
          className="px-3 py-1.5 text-xs sm:text-sm border border-red-300 text-red-700 rounded hover:bg-red-50">
          Decline quote
        </button>
      ) : variant === "banner" ? (
        <button type="button" onClick={() => setOpen(true)}
          className="inline-flex h-11 items-center rounded-lg border border-red-300 bg-white px-3 text-sm font-medium text-red-700 hover:bg-red-50 sm:h-9">
          Decline quote
        </button>
      ) : variant === "row" ? (
        <button type="button" onClick={() => setOpen(true)}
          className="inline-flex min-h-11 items-center px-2 text-xs font-medium text-red-700 hover:text-red-900 sm:min-h-0 sm:py-1">
          Decline
        </button>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg max-h-[85dvh] overflow-y-auto [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7 md:scroll-pb-24">
          {/* The content unmounts on close, so each opening starts fresh. */}
          <DeclineQuoteForm quotes={quotes} initialReason={initialReason}
            onClose={() => setOpen(false)} onDeclined={onDeclined}/>
        </DialogContent>
      </Dialog>
    </>
  );
}

type LoadedQuote = { id: string; context: Loaded | null; error: string | null };

function DeclineQuoteForm({
  quotes,
  initialReason,
  onClose,
  onDeclined,
}: {
  quotes: Quote[];
  initialReason: string;
  onClose: () => void;
  onDeclined?: () => void;
}) {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState<string | null>(quotes.length === 1 ? quotes[0].id : null);
  const [loaded, setLoaded] = useState<LoadedQuote | null>(null);
  const [reason, setReason] = useState(() =>
    (CLOSURE_REASONS as readonly string[]).includes(initialReason) ? initialReason : "");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState(false);
  const [pending, start] = useTransition();
  const [attempt, setAttempt] = useState(0);

  // Load the consequence for the chosen quote; a result for an earlier
  // choice is ignored, so the loading state is derived, not stored.
  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    getDeclineQuoteContext({ order_id: selectedId })
      .then((data) => {
        if (cancelled) return;
        setLoaded(data.ok
          ? { id: selectedId, context: data, error: null }
          : { id: selectedId, context: null, error: data.error });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ id: selectedId, context: null, error: "Could not load this quote. Please try again." });
      });
    return () => { cancelled = true; };
  }, [selectedId, attempt]);

  const current = loaded && loaded.id === selectedId ? loaded : null;
  const loading = selectedId !== null && current === null;
  const context = current?.context ?? null;
  const shownError = error ?? current?.error ?? null;
  const errorRef = useRevealOnShow<HTMLDivElement>(shownError);
  const selected = quotes.find((quote) => quote.id === selectedId) ?? null;
  const refusal = context?.refusal ?? null;

  function submit() {
    // Submit is disabled until a chosen quote's context loads (N9).
    if (!selectedId) return;
    if (!reason) {
      // S2: the missing reason takes focus; its message is announced.
      setReasonError(true);
      requestAnimationFrame(() => document.getElementById("decline-reason")?.focus());
      return;
    }
    setError(null);
    start(async () => {
      try {
        const result = await declineQuote({ order_id: selectedId, reason, note });
        if (!result.ok) { setError(result.error); return; }
        toast.success(`Quote ${selected?.displayId ?? ""} declined`.trim());
        onClose();
        onDeclined?.();
        router.refresh();
      } catch {
        setError("Could not decline the quote. Please try again.");
      }
    });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{selected ? `Decline quote ${selected.displayId}` : "Decline quote"}</DialogTitle>
        <DialogDescription>Record that the customer declined this quote. An admin can un-decline it later.</DialogDescription>
      </DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); submit(); }}
        onChange={(event) => event.stopPropagation()} className="space-y-4">
        {quotes.length > 1 ? (
          <fieldset>
            <legend className={LABEL}>Which quote?</legend>
            <div className="mt-1 space-y-1">
              {quotes.map((quote) => (
                <label key={quote.id} className="flex min-h-11 items-center gap-2 rounded-md border border-slate-200 px-3 text-sm sm:min-h-9">
                  <input type="radio" name="decline-quote" value={quote.id} checked={selectedId === quote.id}
                    onChange={() => { setSelectedId(quote.id); setError(null); }}/>
                  {quote.displayId}
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}

        {loading ? <p role="status" className="text-sm text-slate-500">Loading quote…</p> : null}
        {context ? (
          <p className="text-sm text-slate-700" data-testid="decline-consequence">{context.consequence}</p>
        ) : null}
        {context?.invoiceReminder && !refusal ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">{context.invoiceReminder}</p>
        ) : null}
        {refusal ? (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{refusal}</div>
        ) : null}

        <div>
          <Label htmlFor="decline-reason" className={LABEL}>Reason</Label>
          <div className="mt-1">
            <AppSelect id="decline-reason" value={reason} onChange={(value) => { setReason(value); setReasonError(false); }}
              options={REASON_OPTIONS} placeholder="Select reason" triggerClassName="h-11 sm:h-9 w-full"
              ariaInvalid={reasonError} ariaDescribedBy={reasonError ? "decline-reason-error" : undefined}
              disabled={Boolean(refusal)}/>
          </div>
          {reasonError ? <p id="decline-reason-error" role="alert" className="mt-1 text-xs text-red-600">Select a reason</p> : null}
        </div>
        <div>
          <Label htmlFor="decline-note" className={LABEL}>Note (optional)</Label>
          <Textarea id="decline-note" value={note} onChange={(event) => setNote(event.target.value)}
            maxLength={2000} rows={3} className="mt-1 border-slate-200" disabled={Boolean(refusal)}/>
        </div>

        {shownError ? (
          <div ref={errorRef} role="alert" tabIndex={-1} className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 outline-none">
            {shownError}
            {/* N6: a failed load can be retried in place. */}
            {!error && current?.error ? (
              <button type="button" className="ml-2 inline-flex min-h-11 items-center font-medium underline sm:min-h-0"
                onClick={() => { setLoaded(null); setAttempt((n) => n + 1); }}>Try again</button>
            ) : null}
          </div>
        ) : null}

        <DialogActionBar className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-3 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={pending} className="h-11 sm:h-8">Cancel</Button>
          <Button type="submit" disabled={pending || loading || !context || Boolean(refusal)}
            className="bg-red-600 hover:bg-red-700 text-white h-11 sm:h-8">
            {pending ? "Declining…" : "Decline quote"}
          </Button>
        </DialogActionBar>
      </form>
    </>
  );
}
