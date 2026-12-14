"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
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
import { getReopenContext, reopenLead, type ReopenContext } from "@/lib/actions/leads";
import type { LeadClosureReason } from "@/lib/db/schema";
import { CLOSURE_REASONS, LEAD_SOURCES } from "@/lib/leads/funnel-types";
import { planReopen, REOPEN_CHOICE_MISSING_MESSAGE, type ReopenChoice } from "@/lib/leads/reopen";
import { formatSGD } from "@/lib/money";
import { reopenLeadSchema } from "@/lib/validation/lead";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";
const REASON_OPTIONS = CLOSURE_REASONS.map((reason) => ({ value: reason, label: reason }));
const SOURCE_OPTIONS = LEAD_SOURCES.map((source) => ({ value: source, label: source }));

type Loaded = Extract<ReopenContext, { ok: true }>;
type Draft = { choice: "carry" | "decline" | ""; reason: string };

// Phase 18 §B / UI item 9: shell as the Decline dialog (DialogActionBar,
// h-11 sm:h-8 buttons, 44px close on phones). Copy says "enquiry", never
// "cycle". Every open quote from the last enquiry needs Carry or Decline (no
// default); declined quotes can be brought back. A missing choice is an inline
// error that takes focus; the server re-checks everything.
export function ReopenDialog({
  leadId,
  variant = "strip",
  open: controlledOpen,
  onOpenChange,
  onReopened,
  onCancel,
  beforeOpen,
}: {
  leadId: string;
  /** strip: the closed-lead strip button; none: no trigger (controlled). */
  variant?: "strip" | "none";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onReopened?: () => void | Promise<void>;
  /**
   * UI-B3: fired only when the user dismisses the dialog (Cancel, the close
   * button, Escape or the overlay) — never after a successful Reopen, and a
   * dismissal while the Reopen is in flight is ignored.
   */
  onCancel?: () => void;
  /** Discard confirmation for unsaved edits elsewhere on the page. */
  beforeOpen?: () => boolean;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [reopenPending, setReopenPending] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const { dismiss, succeed } = reopenDialogCloser({ setOpen, onCancel, isPending: () => reopenPending });
  return (
    <>
      {variant === "strip" ? (
        <Button ref={triggerRef} type="button" variant="outline" className="h-11 shrink-0 bg-white sm:h-8"
          onClick={() => { if (beforeOpen && !beforeOpen()) return; setOpen(true); }}>
          Reopen
        </Button>
      ) : null}
      <Dialog open={open} onOpenChange={(next) => { if (next) setOpen(true); else dismiss(); }}>
        <DialogContent className="sm:max-w-lg max-h-[85dvh] overflow-y-auto [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7 md:scroll-pb-24"
          finalFocus={() => focusAfterClose(triggerRef.current)}>
          {open ? (
            <ReopenForm leadId={leadId} onCancel={dismiss} onSucceeded={succeed} onReopened={onReopened}
              onPendingChange={setReopenPending}/>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * UI-B3: the two ways the dialog closes. A user dismissal (Cancel, close
 * button, Escape, overlay) closes and fires onCancel, and is ignored while a
 * Reopen is in flight; a successful Reopen closes WITHOUT onCancel, so a
 * caller that reverts on cancel (the consultation's customer picker) keeps
 * the reopened customer.
 */
export function reopenDialogCloser({ setOpen, onCancel, isPending }: {
  setOpen: (open: boolean) => void;
  onCancel?: () => void;
  isPending: () => boolean;
}) {
  return {
    dismiss(): boolean {
      if (isPending()) return false;
      setOpen(false);
      onCancel?.();
      return true;
    },
    succeed(): void {
      setOpen(false);
    },
  };
}

/**
 * N7: after a successful Reopen the closed-lead strip (and its trigger)
 * unmounts, so focus would fall to <body>. Return it to the trigger while it
 * is still on the page, else to the page heading.
 */
function focusAfterClose(trigger: HTMLElement | null): HTMLElement | boolean {
  if (trigger?.isConnected) return trigger;
  const heading = document.querySelector<HTMLElement>("main h1, h1");
  if (heading) {
    if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
    return heading;
  }
  return true;
}

function ReopenForm({ leadId, onCancel, onSucceeded, onReopened, onPendingChange }: {
  leadId: string;
  /** User dismissal (the Cancel button). */
  onCancel: () => void;
  /** Close after a successful Reopen — never reported as a cancel. */
  onSucceeded: () => void;
  onReopened?: () => void | Promise<void>;
  onPendingChange: (pending: boolean) => void;
}) {
  const router = useRouter();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [source, setSource] = useState("Existing Customer");
  const [ownerId, setOwnerId] = useState("");
  const [note, setNote] = useState("");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [bringBack, setBringBack] = useState<Record<string, boolean>>({});
  const [missing, setMissing] = useState<string[]>([]);
  const [ownerError, setOwnerError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [attempt, setAttempt] = useState(0);
  const formRef = useRef<HTMLFormElement | null>(null);
  const errorRef = useRevealOnShow<HTMLDivElement>(error ?? loadError);

  useEffect(() => { onPendingChange(pending); }, [pending, onPendingChange]);

  useEffect(() => {
    let cancelled = false;
    getReopenContext({ lead_id: leadId })
      .then((data) => {
        if (cancelled) return;
        if (!data.ok) { setLoadError(data.error); return; }
        setLoaded(data);
        setOwnerId(data.lead.ownerId ?? "");
      })
      .catch(() => { if (!cancelled) setLoadError("Could not load this lead. Please try again."); });
    return () => { cancelled = true; };
  }, [leadId, attempt]);

  // S1: focus moves only when a submit (or the server) reports what is
  // missing — not on every edit that clears one entry from the list. A
  // Decline with no reason focuses that quote's reason; otherwise its first
  // radio.
  const focusFirstMissing = (ids: string[], nextDrafts: Record<string, Draft>) => {
    const id = ids[0];
    if (!id) return;
    requestAnimationFrame(() => {
      const form = formRef.current;
      if (!form) return;
      const target = nextDrafts[id]?.choice === "decline"
        ? form.querySelector<HTMLElement>(`[id="reopen-reason-${id}"]`)
        : form.querySelector<HTMLElement>(`input[name="reopen-quote-${id}"]`);
      target?.scrollIntoView({ block: "center" });
      target?.focus();
    });
  };
  const focusOwner = () => requestAnimationFrame(() => {
    const owner = formRef.current?.querySelector<HTMLElement>('[id="reopen-owner"]');
    owner?.scrollIntoView({ block: "center" });
    owner?.focus();
  });

  const choices: ReopenChoice[] = loaded
    ? loaded.liveQuotes.flatMap((quote): ReopenChoice[] => {
        const draft = drafts[quote.id];
        if (draft?.choice === "carry") return [{ order_id: quote.id, choice: "carry" as const }];
        if (draft?.choice === "decline" && draft.reason) return [{ order_id: quote.id, choice: "decline" as const, reason: draft.reason as LeadClosureReason }];
        return [];
      })
    : [];
  const bringBackIds = Object.entries(bringBack).filter(([, on]) => on).map(([id]) => id);
  const preview = loaded
    ? planReopen(
        { funnel_stage: loaded.lead.funnelStage, lead_status: "", is_archived: false, merged_into_lead_id: null, cycle: loaded.lead.cycle },
        loaded.jobs,
        // The consequence counts only completed choices.
        choices,
        bringBackIds,
      )
    : null;
  const consequence = preview?.ok
    ? preview.consequence
    : loaded && !loaded.liveQuotes.length ? "Starts at Qualify Lead, due today." : null;

  const setDraft = (id: string, next: Partial<Draft>) => {
    setDrafts((current) => ({ ...current, [id]: { choice: current[id]?.choice ?? "", reason: current[id]?.reason ?? "", ...next } }));
    setMissing((current) => current.filter((value) => value !== id));
    setError(null);
  };

  function submit() {
    if (!loaded) return;
    const unanswered = loaded.liveQuotes
      .filter((quote) => { const draft = drafts[quote.id]; return !draft?.choice || (draft.choice === "decline" && !draft.reason); })
      .map((quote) => quote.id);
    if (!ownerId) {
      setOwnerError("Choose who owns the new enquiry.");
      focusOwner();
      return;
    }
    if (unanswered.length) {
      setMissing(unanswered);
      setError(REOPEN_CHOICE_MISSING_MESSAGE);
      focusFirstMissing(unanswered, drafts);
      return;
    }
    const payload = {
      lead_id: loaded.lead.id,
      expected_updated_at: loaded.lead.updatedAt,
      source,
      owner_id: ownerId,
      note,
      live_quotes: choices,
      bring_back: bringBackIds,
    };
    const valid = reopenLeadSchema.safeParse(payload);
    if (!valid.success) { setError(valid.error.issues[0]?.message ?? "Check the reopen details."); return; }
    setError(null);
    start(async () => {
      try {
        const result = await reopenLead(payload);
        if (!result.ok) {
          setError(result.error);
          if (result.missing?.length) {
            setMissing(result.missing);
            focusFirstMissing(result.missing, drafts);
          }
          return;
        }
        toast.success(`Lead ${loaded.lead.leadRef} reopened — ${result.consequence}`);
        onSucceeded();
        await onReopened?.();
        router.refresh();
      } catch {
        setError("Could not reopen this lead. Please try again.");
      }
    });
  }

  const shownError = error ?? loadError;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{loaded ? `Reopen ${loaded.lead.name}` : "Reopen lead"}</DialogTitle>
        <DialogDescription>
          {loaded
            ? `Start a new enquiry on lead ${loaded.lead.leadRef}. The last enquiry ended ${loaded.lead.funnelStage}${loaded.lead.funnelStage !== "Won" && loaded.lead.closureReason ? ` (${loaded.lead.closureReason})` : ""}.`
            : "Start a new enquiry on this lead."}
        </DialogDescription>
      </DialogHeader>
      {!loaded && !loadError ? <p role="status" className="text-sm text-slate-500">Loading lead…</p> : null}
      {loaded ? (
        <form ref={formRef} onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); submit(); }}
          onChange={(event) => event.stopPropagation()} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="reopen-source" className={LABEL}>Source</Label>
              <div className="mt-1"><AppSelect id="reopen-source" value={source} onChange={setSource} options={SOURCE_OPTIONS} triggerClassName="h-11 sm:h-9 w-full"/></div>
            </div>
            <div>
              <Label htmlFor="reopen-owner" className={LABEL}>Owner</Label>
              {/* S3: the Owner error is tied to its field and takes focus. */}
              <div className="mt-1"><AppSelect id="reopen-owner" value={ownerId} onChange={(value) => { setOwnerId(value); setOwnerError(null); }} placeholder="Select owner"
                options={loaded.consultants.map((person) => ({ value: person.id, label: person.full_name ?? "Unnamed" }))} triggerClassName="h-11 sm:h-9 w-full"
                ariaInvalid={Boolean(ownerError)} ariaDescribedBy={ownerError ? "reopen-owner-error" : undefined}/></div>
              {ownerError ? <p id="reopen-owner-error" className="mt-1 text-xs text-red-600">{ownerError}</p> : null}
            </div>
          </div>

          {loaded.liveQuotes.length ? (
            <div className="space-y-2">
              <p className={LABEL}>Open quotes from the last enquiry</p>
              {loaded.liveQuotes.map((quote, index) => {
                const draft = drafts[quote.id];
                const isMissing = missing.includes(quote.id);
                return (
                  <fieldset key={quote.id}
                    className={`rounded-lg border p-3 ${isMissing ? "border-red-300" : "border-slate-200"}`}>
                    <legend id={`reopen-quote-legend-${index}`} className="px-1 text-sm font-medium text-slate-900">{quote.displayId} · {quote.status} · {formatSGD(quote.totalCents)}</legend>
                    {/* N8: aria-invalid belongs on the radio group, not the fieldset. */}
                    <div role="radiogroup" aria-labelledby={`reopen-quote-legend-${index}`}
                      aria-invalid={(isMissing && !draft?.choice) || undefined}
                      aria-describedby={isMissing ? `reopen-missing-${index}` : undefined}
                      className="flex flex-wrap gap-2">
                      <label className="flex min-h-11 items-center gap-2 rounded-md border border-slate-200 px-3 text-sm sm:min-h-9">
                        <input type="radio" name={`reopen-quote-${quote.id}`} checked={draft?.choice === "carry"} onChange={() => setDraft(quote.id, { choice: "carry" })}/>
                        Carry into the new enquiry
                      </label>
                      <label className={`flex min-h-11 items-center gap-2 rounded-md border border-slate-200 px-3 text-sm sm:min-h-9 ${quote.declineRefusal ? "opacity-60" : ""}`}>
                        <input type="radio" name={`reopen-quote-${quote.id}`} checked={draft?.choice === "decline"} disabled={Boolean(quote.declineRefusal)}
                          onChange={() => setDraft(quote.id, { choice: "decline" })}/>
                        Decline
                      </label>
                    </div>
                    {quote.declineRefusal ? <p className="mt-1 text-xs text-slate-500">{quote.declineRefusal}</p> : null}
                    {draft?.choice === "decline" ? (
                      <div className="mt-2">
                        <Label htmlFor={`reopen-reason-${quote.id}`} className={LABEL}>Reason</Label>
                        <div className="mt-1"><AppSelect id={`reopen-reason-${quote.id}`} value={draft.reason} onChange={(value) => setDraft(quote.id, { reason: value })}
                          options={REASON_OPTIONS} placeholder="Select reason" triggerClassName="h-11 sm:h-9 w-full" ariaInvalid={isMissing && !draft.reason}
                          ariaDescribedBy={isMissing && !draft.reason ? `reopen-missing-${index}` : undefined}/></div>
                      </div>
                    ) : null}
                    {isMissing ? <p id={`reopen-missing-${index}`} className="mt-1 text-xs text-red-600">Choose Carry or Decline{draft?.choice === "decline" ? " and a reason" : ""}.</p> : null}
                  </fieldset>
                );
              })}
            </div>
          ) : null}

          {loaded.declinedQuotes.length ? (
            <fieldset className="space-y-2">
              <legend className={LABEL}>Declined quotes</legend>
              {loaded.declinedQuotes.map((quote) => (
                <label key={quote.id} className="flex min-h-11 items-center gap-2 rounded-md border border-slate-200 px-3 text-sm sm:min-h-9">
                  <input type="checkbox" checked={Boolean(bringBack[quote.id])} onChange={(event) => { setBringBack((current) => ({ ...current, [quote.id]: event.target.checked })); setError(null); }}/>
                  <span>Bring back {quote.displayId} · {formatSGD(quote.totalCents)}{quote.declinedReason ? ` · declined (${quote.declinedReason})` : ""}</span>
                </label>
              ))}
            </fieldset>
          ) : null}

          <div>
            <Label htmlFor="reopen-note" className={LABEL}>Note (optional)</Label>
            <Textarea id="reopen-note" value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} rows={3} className="mt-1 border-slate-200"/>
          </div>

          {consequence ? <p className="text-sm text-slate-700" data-testid="reopen-consequence">{consequence}</p> : null}
          {shownError ? <div ref={errorRef} role="alert" tabIndex={-1} className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 outline-none">{shownError}</div> : null}

          <DialogActionBar className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-3 pt-1">
            <Button type="button" variant="ghost" onClick={onCancel} disabled={pending} className="h-11 sm:h-8">Cancel</Button>
            <Button type="submit" disabled={pending} className="h-11 sm:h-8">{pending ? "Reopening…" : "Reopen lead"}</Button>
          </DialogActionBar>
        </form>
      ) : shownError ? (
        <div ref={errorRef} role="alert" tabIndex={-1} className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 outline-none">
          {shownError}
          {/* N6: a failed load can be retried in place. */}
          {loadError ? (
            <button type="button" className="ml-2 inline-flex min-h-11 items-center font-medium underline sm:min-h-0"
              onClick={() => { setLoadError(null); setAttempt((n) => n + 1); }}>Try again</button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
