"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Copy, Download, ExternalLink, Plus, RefreshCw, Share2, Trash2 } from "lucide-react";
import { toast } from "sonner";

import {
  adoptZohoQuotationUi,
  confirmQuotationSentUi,
  confirmZohoCustomerUi,
  createAndConfirmZohoCustomerUi,
  getQuotationPdfUrlUi,
  getZohoQuotationOptionsUi,
  importExistingZohoQuotation,
  overwriteZohoWithCrmQuotationUi,
  previewQuotationZohoDiffUi,
  recoverStaleQuotationClaimUi,
  reconcileUncertainQuotationUi,
  retrySalutationSyncUi,
  saveQuotationUi,
  searchZohoCustomersUi,
  syncQuotationUi,
} from "@/lib/actions/quotations";
import type { ActionResult } from "@/lib/user-facing-error";
import { FormActionBar } from "@/components/forms/form-action-bar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DEFAULT_QUOTATION_TERMS, defaultCustomerMessage, isGeneratedCustomerMessage, parseRateDraftCents, quotationTotalCents } from "@/lib/quotations/model";
import { optionsAfterCustomerLink, resolveLinkedCustomer, type ZohoLinkedIdentity } from "@/lib/quotations/customer-link";
import { catalogueItemDescription } from "@/lib/orders/mesh-quotation-description";
import type { QuotationLineInput } from "@/lib/validation/quotation";

type Quote = {
  id: string; revision: number; status: string; issueDate: string; expiryDate: string | null;
  lines: QuotationLineInput[]; totalCents: number; customerMessage: string; notes: string; terms: string;
  estimateNumber: string | null; invoiceNumber: string | null; updatedAt: string; syncError: string | null;
  invoiceSyncState: string; invoiceSyncError: string | null; paymentNumber: string | null;
  paymentSyncState: string; paymentSyncError: string | null; hasZohoEstimate: boolean; hasZohoInvoice: boolean; hasPdf: boolean; sentAt: string | null;
};

type Props = {
  orderId: string; displayId: string; customerName: string; productLine: "curtain" | "mesh"; quotedCents: number;
  depositCents: number; defaultNotes: string;
  /**
   * Mesh orders only: the room-by-room draw summary built from the saved rooms
   * and panels. Seeds a new quotation's first line and backs each line's
   * "Fill from rooms" button. Curtain orders pass nothing.
   */
  generatedDescription?: string;
  /** Order carries a track-only window — the seed line names it honestly. */
  hasTrackOnly?: boolean;
  quote: Quote | null; history: Array<{ id: string; revision: number; estimateNumber: string | null; sentAt: string | null; supersededAt: string | null; totalCents: number; hasPdf: boolean }>;
  versions: Array<{ id: string; version: number; totalCents: number; createdAt: string; hasPdf: boolean }>;
  linkedContactId: string | null; canManage: boolean; canReviewZoho: boolean; canConfirmDeposit: boolean; canRepairDeposit: boolean; configured: boolean;
  /** A customer title whose Zoho push is not yet confirmed, with the last failure. */
  pendingSalutation?: string | null; salutationSyncError?: string | null;
  quotationStageComplete: boolean; currentOrderStatus: string;
  /** Phase 18 D5 / UI 12: Extend links here with ?focus=expiry — open the details and focus Valid until. */
  focusExpiry?: boolean;
};

type Options = Extract<Awaited<ReturnType<typeof getZohoQuotationOptionsUi>>, { ok: true }>["data"];
type ZohoReview = Extract<Awaited<ReturnType<typeof previewQuotationZohoDiffUi>>, { ok: true }>["data"];

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const money = (cents: number) => new Intl.NumberFormat("en-SG", { style: "currency", currency: "SGD" }).format(cents / 100);

function initialLines(quote: Quote | null, quotedCents: number, productLine: Props["productLine"], hasTrackOnly: boolean, generatedDescription = ""): QuotationLineInput[] {
  const name = productLine === "mesh"
    ? "Mesh"
    : hasTrackOnly
      ? "Curtains, blinds and tracks"
      : "Curtains and blinds";
  const description = productLine === "mesh" ? generatedDescription : "";
  return quote?.lines ?? [{ zohoItemId: null, name, description, quantity: 1, rateCents: quotedCents, discountPercent: 0 }];
}

function shiftRateDrafts(drafts: Record<number, string>, removedIndex: number): Record<number, string> {
  const next: Record<number, string> = {};
  for (const [key, value] of Object.entries(drafts)) {
    const i = Number(key);
    if (i !== removedIndex) next[i > removedIndex ? i - 1 : i] = value;
  }
  return next;
}

/**
 * X1 (Extend, ?focus=expiry): what the focus effect does with Valid until.
 * The fieldset is disabled while options load (a transition) or Zoho is
 * checked, and disabling it drops focus to <body> — so focus is re-applied
 * each time the input is enabled again, until the user has left the input
 * themselves (`done`) or put focus somewhere else first.
 */
export function expiryFocusAction(state: {
  focusExpiry: boolean;
  done: boolean;
  inputEnabled: boolean;
  /** document.activeElement is the Valid until input. */
  activeIsInput: boolean;
  /** document.activeElement is <body>/<html>/none — nobody holds focus. */
  activeIsNeutral: boolean;
}): "wait" | "focus" | "stop" {
  if (!state.focusExpiry || state.done) return "stop";
  if (!state.inputEnabled || state.activeIsInput) return "wait";
  return state.activeIsNeutral ? "focus" : "stop";
}

export function QuotationWorkspace(props: Props) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [options, setOptions] = useState<Options | null>(null);
  const [lines, setLines] = useState(() => initialLines(props.quote, props.quotedCents, props.productLine, props.hasTrackOnly ?? false, props.generatedDescription));
  const fillDescription = props.productLine === "mesh" ? props.generatedDescription ?? "" : "";
  const [rateDrafts, setRateDrafts] = useState<Record<number, string>>({});
  const [issueDate, setIssueDate] = useState(props.quote?.issueDate ?? today());
  const [expiryDate, setExpiryDate] = useState(props.quote?.expiryDate ?? "");
  const [message, setMessage] = useState(props.quote?.customerMessage ?? defaultCustomerMessage({ customerName: props.customerName, displayId: props.displayId, totalCents: props.quotedCents, expiryDate: props.quote?.expiryDate ?? null }));
  const [notes, setNotes] = useState(props.quote?.notes ?? props.defaultNotes);
  const [terms, setTerms] = useState(props.quote?.terms ?? DEFAULT_QUOTATION_TERMS);
  const [dirty, setDirty] = useState(false);
  const [messageCustomized, setMessageCustomized] = useState(() => {
    if (!props.quote?.customerMessage) return false;
    return !isGeneratedCustomerMessage(
      props.quote.customerMessage,
      {
        customerName: props.customerName,
        totalCents: props.quote.totalCents,
        expiryDate: props.quote.expiryDate,
      },
      [props.displayId, ...(props.quote.estimateNumber ? [props.quote.estimateNumber] : [])],
    );
  });
  const [preview, setPreview] = useState<{ url: string; fileName: string; kind: "quotation" | "invoice" } | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [channel, setChannel] = useState("WhatsApp");
  const [sendNote, setSendNote] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [review, setReview] = useState<ZohoReview | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const reviewSeq = useRef(0);
  const checkSeq = useRef(0);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkingZoho, setCheckingZoho] = useState(Boolean(props.configured && props.quote?.hasZohoEstimate));
  const [quoteCheck, setQuoteCheck] = useState<ZohoReview | null>(null);
  const refreshZohoCheck = useCallback(async () => {
    if (!props.configured || !props.quote?.hasZohoEstimate) return;
    const sequence = ++checkSeq.current;
    setCheckingZoho(true); setCheckError(null);
    try {
      if (props.canReviewZoho && props.quote?.id) {
        const comparison = await previewQuotationZohoDiffUi(props.quote.id);
        if (sequence !== checkSeq.current) return;
        if (!comparison.ok) throw new Error(comparison.error);
        setQuoteCheck(comparison.data);
      }
    } catch (error) { if (sequence === checkSeq.current) { setCheckError(error instanceof Error ? error.message : "Could not check Zoho. Retry."); setQuoteCheck(null); } }
    finally { if (sequence === checkSeq.current) setCheckingZoho(false); }
  }, [props.configured, props.quote?.hasZohoEstimate, props.quote?.id, props.canReviewZoho]);
  useEffect(() => { const timer = setTimeout(() => void refreshZohoCheck(), 0); return () => { clearTimeout(timer); checkSeq.current += 1; }; }, [refreshZohoCheck, props.quote?.updatedAt, props.currentOrderStatus]);
  const [reviewChoice, setReviewChoice] = useState<"adopt" | "overwrite" | null>(null);
  const [quotationDetailsOpen, setQuotationDetailsOpen] = useState(
    Boolean(props.focusExpiry) || (!props.quotationStageComplete && props.quote?.status !== "sent" && !props.quote?.hasZohoInvoice),
  );
  const expiryInputRef = useRef<HTMLInputElement | null>(null);
  const expiryFocusDone = useRef(false);
  const expiryScrolled = useRef(false);
  const [importNumber, setImportNumber] = useState("");
  const [importChannel, setImportChannel] = useState("WhatsApp");
  const [matchingOpen, setMatchingOpen] = useState(!props.linkedContactId);
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerMatches, setCustomerMatches] = useState<Options["candidates"] | null>(null);
  // The linked identity confirmed in-session. It lands immediately — before
  // the options re-read — so the summary and the dependent quote controls
  // reflect the link even while Zoho enrichment is still loading.
  const [linked, setLinked] = useState<ZohoLinkedIdentity | null>(null);
  const [optionsFailed, setOptionsFailed] = useState(false);
  const optionsSeq = useRef(0);
  const confirmedRef = useRef<HTMLDivElement | null>(null);
  const total = useMemo(() => quotationTotalCents(lines), [lines]);
  const generatedMessage = defaultCustomerMessage({ customerName: props.customerName, displayId: props.quote?.estimateNumber ?? props.displayId, totalCents: total, expiryDate: expiryDate || null });
  const displayedMessage = messageCustomized ? message : generatedMessage;
  const messageStale = messageCustomized && message !== generatedMessage;

  const loadOptions = useCallback(async () => {
    if (!props.configured) return;
    const sequence = ++optionsSeq.current;
    try {
      const data = unwrap(await getZohoQuotationOptionsUi(props.orderId));
      // A response started before a newer load — or before a link confirm —
      // is stale and must never overwrite the current state.
      if (sequence !== optionsSeq.current) return;
      setOptions(data);
      if (data.linkedContact) setLinked(data.linkedContact);
      setOptionsFailed(false);
    } catch (error) {
      if (sequence !== optionsSeq.current) return;
      setOptionsFailed(true);
      toast.error(error instanceof Error ? error.message : "Could not load Zoho Books");
    }
  }, [props.configured, props.orderId]);

  useEffect(() => { start(async () => { await loadOptions(); }); }, [loadOptions]);

  // Shared success path for confirm-match and create-and-confirm: the
  // authoritative identity returned by the action drives the UI immediately,
  // matching closes and a guarded re-read enriches it. The returned identity
  // survives an enrichment failure — Retry re-reads, it never re-POSTs.
  function onZohoCustomerLinked(identity: ZohoLinkedIdentity) {
    optionsSeq.current += 1; // discard any in-flight options read — it predates the link
    setLinked(identity);
    setOptions((current) => optionsAfterCustomerLink(current, identity));
    setMatchingOpen(false);
    setCustomerQuery("");
    setCustomerMatches(null);
    setTimeout(() => confirmedRef.current?.focus(), 0);
    start(async () => { await loadOptions(); });
  }

  function mutateLine(index: number, patch: Partial<QuotationLineInput>) {
    setLines((current) => current.map((line, i) => i === index ? { ...line, ...patch } : line)); setDirty(true);
  }
  function clearRateDraft(index: number) {
    setRateDrafts((drafts) => {
      const next = { ...drafts };
      delete next[index];
      return next;
    });
  }
  function unwrap<T>(result: ActionResult<T>): T {
    if (!result.ok) throw new Error(result.error);
    return result.data;
  }
  function run(task: () => Promise<unknown>, success: string, clearDirty = false) {
    start(async () => {
      try { await task(); toast.success(success); if (clearDirty) setDirty(false); router.refresh(); }
      catch (error) { toast.error(error instanceof Error ? error.message : "Something went wrong"); }
    });
  }
  const save = async () => unwrap(await saveQuotationUi({ orderId: props.orderId, quotationId: props.quote?.id ?? null, expectedUpdatedAt: props.quote?.updatedAt ?? null, issueDate, expiryDate: expiryDate || null, lines, customerMessage: displayedMessage, notes, terms }));

  async function openPdf(download: boolean, quotationId = props.quote?.id) {
    if (!quotationId) return;
    try {
      const result = unwrap(await getQuotationPdfUrlUi(quotationId, download));
      if (download) {
        const link = document.createElement("a"); link.href = result.url; link.download = result.fileName; link.click();
      } else setPreview({ ...result, kind: "quotation" });
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not open quotation"); }
  }

  async function sharePdf() {
    if (!props.quote) return;
    try {
      const result = unwrap(await getQuotationPdfUrlUi(props.quote.id, false));
      const blob = await (await fetch(result.url)).blob();
      const file = new File([blob], result.fileName, { type: "application/pdf" });
      if (!navigator.share || !navigator.canShare?.({ files: [file] })) throw new Error("Sharing files is not supported on this device");
      await navigator.share({ files: [file], title: result.fileName });
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not share quotation"); }
  }

  async function openZohoReview() {
    if (!props.quote) return;
    const seq = ++reviewSeq.current;
    setReviewOpen(true);
    setReview(null);
    setReviewError(null);
    setReviewChoice(null);
    try {
      const data = unwrap(await previewQuotationZohoDiffUi(props.quote.id));
      if (reviewSeq.current === seq) setReview(data);
    } catch (error) {
      if (reviewSeq.current === seq) setReviewError(error instanceof Error ? error.message : "Could not load the Zoho quotation");
    }
  }

  function applyZohoReview(choice: "adopt" | "overwrite") {
    if (!review || review.invoiced) return;
    const input = { quotationId: review.quotationId, expectedUpdatedAt: review.crmRevision, remoteFingerprint: review.remoteFingerprint };
    run(async () => {
      if (choice === "adopt") unwrap(await adoptZohoQuotationUi(input));
      else unwrap(await overwriteZohoWithCrmQuotationUi(input));
      setReviewOpen(false);
      setReview(null);
    }, choice === "adopt" ? "Zoho details applied to this quotation" : "Zoho quotation updated from the CRM", true);
  }

  // The session-confirmed identity wins over the initial prop and a stale
  // options read; the options re-read enriches it in place.
  const { id: linkedContactId, contact: linkedContact } = resolveLinkedCustomer({
    options, sessionLinked: linked, propLinkedContactId: props.linkedContactId,
  });
  const sent = props.quote?.status === "sent";
  const previouslySent = Boolean(props.quote?.sentAt);
  const synced = (props.quote?.status === "zoho_draft" || sent) && !dirty;
  const processing = props.quote?.status === "syncing" || props.quote?.status === "sending";
  const invoiced = Boolean(props.quote?.hasZohoInvoice || quoteCheck?.invoiced);
  // Extend (?focus=expiry): whenever the fieldset is editable, bring Valid
  // until into view (once) and focus it — whatever the Zoho state. The
  // options load disables the fieldset right after mount and that drops
  // focus, so it is re-applied on each re-enable until the user moves on.
  useEffect(() => {
    const input = expiryInputRef.current;
    const active = typeof document === "undefined" ? null : document.activeElement;
    const action = expiryFocusAction({
      focusExpiry: Boolean(props.focusExpiry),
      done: expiryFocusDone.current,
      inputEnabled: Boolean(input && !input.matches(":disabled")),
      activeIsInput: Boolean(input && active === input),
      activeIsNeutral: !active || active === document.body || active === document.documentElement,
    });
    if (action === "stop") { expiryFocusDone.current = true; return; }
    if (action !== "focus" || !input) return;
    if (!expiryScrolled.current) { expiryScrolled.current = true; input.scrollIntoView({ block: "center" }); }
    input.focus({ preventScroll: true });
  }, [props.focusExpiry, checkingZoho, invoiced, processing, pending]);
  const unsynced = dirty || (previouslySent && props.quote?.status === "local_draft") || props.quote?.status === "sync_failed";
  const restorableZohoStatus = ["local_draft", "conflict", "sync_failed"].includes(props.quote?.status ?? "");
  const matchesZohoInRestorableStatus = Boolean(
    !invoiced
    && !checkingZoho
    && quoteCheck
    && quoteCheck.identical
    && props.quote?.hasZohoEstimate
    && restorableZohoStatus,
  );
  const showRestoreZohoSync = Boolean(
    props.canReviewZoho
    && matchesZohoInRestorableStatus
    && quoteCheck
    && !dirty
    && !processing
    && !props.quotationStageComplete
    && quoteCheck.adoptIssues.length === 0,
  );
  const statusText = checkError ? "Zoho check failed" : checkingZoho ? "Checking Zoho…" : matchesZohoInRestorableStatus ? "Matches Zoho · restore sync to continue" : quoteCheck?.identical ? "Quotation synced" : invoiced ? processing ? "Checking invoiced quotation…" : "Invoiced in Zoho · editing locked" : sent && !dirty ? "Sent quotation"
    : previouslySent && unsynced ? "Sent · changes not synced to Zoho"
    : props.quote?.status === "zoho_draft" && !dirty ? "Zoho draft ready"
    : props.quote?.status === "syncing" ? "Syncing with Zoho"
    : props.quote?.status === "sending" ? "Confirming sent with Zoho"
    : props.quote?.status === "conflict" ? "Needs reconciliation"
    : props.quote ? "Changes not synced" : "Local draft";
  const revisedSend = props.currentOrderStatus === "order_recorded" && props.quote?.status === "sent" && previouslySent;
  const showRevisedSendConfirmation = props.canManage && revisedSend && !invoiced && !checkingZoho && (!quoteCheck || quoteCheck.identical) && !dirty;

  return (
    <section id="quotation-workspace" className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 className="text-base font-semibold text-slate-900">{invoiced ? "Customer invoice" : "Customer quotation"}</h2><p className="mt-1 text-sm text-slate-500">{!invoiced && <>Version {props.quote?.revision ?? 1} · </>}{statusText}</p></div>
        {(invoiced ? props.quote?.invoiceNumber : props.quote?.estimateNumber) && <span className="rounded-full bg-teal-50 px-3 py-1 text-xs font-medium text-teal-800">{invoiced ? props.quote?.invoiceNumber : props.quote?.estimateNumber}</span>}
      </div>
      {!props.configured && <p className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-900">Zoho Books is not ready. Local quote editing remains available, but an admin must reconnect Zoho Books before customer matching or official quotation generation.</p>}
      {!invoiced && !checkingZoho && props.quote?.syncError && <p role="alert" className="mt-4 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{props.quote.syncError}</p>}
      {!invoiced && dirty && props.quote?.estimateNumber && <p className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-900">Changes not synced. Update the Zoho draft and refresh the PDF before sending.</p>}

      {!invoiced && !checkingZoho && quoteCheck?.identical && <p className="mt-3 text-sm text-emerald-700">The saved quotation matches Zoho.</p>}
      <div className="mt-5 border-t pt-5">
        <h3 className="text-sm font-semibold text-slate-900">Zoho customer</h3>
        {linkedContactId && !matchingOpen ? <div ref={confirmedRef} tabIndex={-1} role="status" className="mt-2 text-sm text-emerald-700">Confirmed Zoho customer{linkedContact ? <><strong> · {linkedContact.name}</strong><div className="text-xs text-slate-500">{[linkedContact.phone, linkedContact.email].filter(Boolean).join(" · ") || linkedContact.id}</div></> : <> · {linkedContactId}</>}{props.canManage && !props.quote?.estimateNumber && <Button className="ml-2 h-11" variant="outline" onClick={() => setMatchingOpen(true)}>Change Zoho customer</Button>}{optionsFailed && <Button className="ml-2 h-11" variant="outline" disabled={pending} onClick={() => start(async () => { await loadOptions(); })}>Reload Zoho details</Button>}</div> : (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-slate-500">Choose deliberately—customer names and phone numbers are not unique in Zoho.</p>
            <div className="flex gap-2"><Input className="h-11" placeholder="Search name, mobile or email" value={customerQuery} onChange={(e) => setCustomerQuery(e.target.value)} /><Button className="h-11" variant="outline" disabled={pending || customerQuery.trim().length < 2} onClick={() => start(async () => { try { setCustomerMatches(unwrap(await searchZohoCustomersUi(props.orderId, customerQuery))); } catch (error) { toast.error(error instanceof Error ? error.message : "Search failed"); } })}>Search</Button></div>
            {(customerMatches ?? options?.candidates ?? []).map((candidate) => <div key={candidate.id} className="flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between"><div className="text-sm"><strong>{candidate.name}</strong><div className="text-xs text-slate-500">{[candidate.company, candidate.phone, candidate.email].filter(Boolean).join(" · ") || "No contact details"}</div></div>{props.canManage && <Button className="h-11" variant="outline" disabled={pending} onClick={() => run(async () => { onZohoCustomerLinked(unwrap(await confirmZohoCustomerUi({ orderId: props.orderId, zohoContactId: candidate.id }))); }, "Zoho customer confirmed")}>Confirm match</Button>}</div>)}
            {customerMatches?.length === 0 && <p className="rounded border border-slate-200 p-3 text-sm text-slate-500">No matching Zoho customers found. Try a mobile number, email, or another spelling.</p>}
            {props.canManage && <Button className="h-11" variant="outline" disabled={pending || !options} onClick={() => { if (window.confirm(`Create a new Zoho customer for ${props.customerName}? Check the matches above first to avoid duplicates.`)) run(async () => { onZohoCustomerLinked(unwrap(await createAndConfirmZohoCustomerUi(props.orderId))); }, "Zoho customer created and linked"); }}>Create new Zoho customer</Button>}
            {optionsFailed && <Button className="h-11" variant="outline" disabled={pending} onClick={() => start(async () => { await loadOptions(); })}>Reload Zoho details</Button>}
          </div>
        )}
        {(() => {
          // Once options have loaded they are authoritative for the link
          // fields — a loaded null means the marker cleared and must NOT fall
          // back to a stale SSR prop.
          const pendingTitle = options ? (options.pendingSalutation ?? null) : (props.pendingSalutation ?? null);
          const syncError = options ? (options.salutationSyncError ?? null) : (props.salutationSyncError ?? null);
          if (pendingTitle === null && !syncError) return null;
          return <div className="mt-2 flex flex-col gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between">
            <span>Zoho customer details are awaiting confirmation{pendingTitle ? ` — title “${pendingTitle}”` : ""}{syncError ? ` — ${syncError}` : ""}. The CRM record is saved; the title and display name are not yet confirmed in Zoho, and retry pushes both.</span>
            {props.canManage && <Button className="h-11" variant="outline" disabled={pending} onClick={() => start(async () => {
              // The retry never saves the quote — dirty line edits stay
              // dirty. The guarded re-read ALWAYS refreshes the banner from
              // the link row — success clears it, a still-parked sync keeps
              // showing the real error.
              try {
                unwrap(await retrySalutationSyncUi(props.orderId));
                toast.success("Customer title and display name synced to Zoho");
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Something went wrong");
              }
              await loadOptions();
              router.refresh();
            })}>Retry</Button>}
          </div>;
        })()}
      </div>

      <details
        className="group mt-5 border-t"
        open={quotationDetailsOpen}
        onToggle={(event) => setQuotationDetailsOpen(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-4 text-sm hover:text-teal-700">
          <span className="font-semibold text-slate-900">{invoiced ? `Historical quotation · ${props.quote?.estimateNumber ?? "local"}` : "Quotation details"}</span>
          <span className="flex items-center gap-3 text-xs text-slate-500">
            <span>{lines.length} {lines.length === 1 ? "line" : "lines"} · {money(total)}</span>
            <span className="font-medium text-teal-700 group-open:hidden">Show</span>
            <span className="hidden font-medium text-teal-700 group-open:inline">Hide</span>
          </span>
        </summary>
      {invoiced && props.quote?.hasPdf && <div className="mb-3 flex gap-2"><Button className="h-11" variant="outline" onClick={() => openPdf(false)}>Preview historical quotation</Button><Button className="h-11" variant="outline" onClick={() => openPdf(true)}>Download</Button></div>}
      <fieldset disabled={!props.canManage || pending || processing || invoiced || checkingZoho} className="space-y-4 border-t pt-5 disabled:opacity-70">
        <legend className="sr-only">Quotation details</legend>
        <div className="grid gap-3 sm:grid-cols-2"><label className="text-sm font-medium">Issue date<Input className="mt-1 h-11" type="date" value={issueDate} onChange={(e) => { setIssueDate(e.target.value); setDirty(true); }} /></label><label className="text-sm font-medium">Valid until{!props.canManage || invoiced ? <div className="mt-1 flex h-11 items-center rounded-md border border-slate-200 px-3 text-sm text-slate-600">{expiryDate || "No expiry"}</div> : <Input ref={expiryInputRef} className="mt-1 h-11" type="date" value={expiryDate} onChange={(e) => { setExpiryDate(e.target.value); setDirty(true); }} onBlur={(e) => { if (!e.currentTarget.matches(":disabled")) expiryFocusDone.current = true; }} />}</label></div>
        <div className="space-y-3">
          {lines.map((line, index) => <div key={index} className="rounded-lg border border-slate-200 p-3">
            <div className="flex items-start gap-2"><label className="flex-1 text-xs font-medium text-slate-600">Catalogue item<select className="mt-1 h-11 w-full rounded-md border border-slate-300 bg-white px-3 text-sm" value={line.zohoItemId ?? ""} onChange={(e) => { const item = options?.items.find((row) => row.id === e.target.value); mutateLine(index, item ? { zohoItemId: item.id, name: item.name, description: catalogueItemDescription(props.productLine, line.description, item.description), rateCents: item.rateCents } : { zohoItemId: null }); clearRateDraft(index); }}><option value="">Custom line</option>{options?.items.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>{lines.length > 1 && <Button aria-label="Remove line" className="mt-6 h-11 w-11" variant="ghost" onClick={() => { setLines((v) => v.filter((_, i) => i !== index)); setRateDrafts((d) => shiftRateDrafts(d, index)); setDirty(true); }}><Trash2 /></Button>}</div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2"><label className="text-xs font-medium text-slate-600">Line name<Input className="mt-1 h-11" disabled={Boolean(line.zohoItemId)} title={line.zohoItemId ? "Catalogue names come from Zoho Books" : undefined} value={line.name} onChange={(e) => mutateLine(index, { name: e.target.value })} /></label><div className="sm:col-span-2"><label className="block text-xs font-medium text-slate-600">Description<Textarea rows={4} className="mt-1" value={line.description} onChange={(e) => mutateLine(index, { description: e.target.value })} /></label>{fillDescription && <Button type="button" className="mt-2 h-11" variant="outline" onClick={() => mutateLine(index, { description: fillDescription })}>Fill from rooms</Button>}</div><label className="text-xs font-medium text-slate-600">Quantity<Input className="mt-1 h-11" type="number" min="0.01" step="0.01" value={line.quantity} onChange={(e) => mutateLine(index, { quantity: Number(e.target.value) })} /></label><label className="text-xs font-medium text-slate-600">Rate (SGD)<Input className="mt-1 h-11" type="number" step="0.01" value={rateDrafts[index] ?? line.rateCents / 100} onChange={(e) => { const text = e.target.value; setRateDrafts((d) => ({ ...d, [index]: text })); const rateCents = parseRateDraftCents(text); if (rateCents !== null) mutateLine(index, { rateCents }); }} onBlur={() => clearRateDraft(index)} /></label><label className="text-xs font-medium text-slate-600">Discount %<Input className="mt-1 h-11" type="number" min="0" max="100" step="0.01" value={line.discountPercent} onChange={(e) => mutateLine(index, { discountPercent: Number(e.target.value) })} /></label></div>
          </div>)}
          <Button className="h-11" variant="outline" onClick={() => { setLines((v) => [...v, { zohoItemId: null, name: "", description: "", quantity: 1, rateCents: 0, discountPercent: 0 }]); setDirty(true); }}><Plus /> Add line</Button>
        </div>
        <div className="flex justify-between border-y py-3 text-base font-semibold"><span>Total</span><span>{money(total)}</span></div>
        <label className="block text-sm font-medium">Customer message<div className="mt-1 flex gap-2"><Textarea rows={5} value={displayedMessage} onChange={(e) => { setMessage(e.target.value); setMessageCustomized(true); setDirty(true); }} /><Button type="button" aria-label="Copy message" className="h-11 w-11" variant="outline" onClick={async () => { try { await navigator.clipboard.writeText(displayedMessage); toast.success("Message copied"); } catch { toast.error("Could not copy the message"); } }}><Copy /></Button></div>{messageStale && <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-700">This custom message differs from the current amount, date, or quote number.<Button type="button" size="sm" variant="outline" onClick={() => { setMessage(generatedMessage); setMessageCustomized(false); setDirty(true); }}>Reset to generated message</Button></span>}</label>
        <details><summary className="cursor-pointer text-sm font-medium text-teal-700">Notes and terms</summary><div className="mt-3 space-y-3"><label className="block text-sm">Notes<Textarea className="mt-1" value={notes} onChange={(e) => { setNotes(e.target.value); setDirty(true); }} /></label><label className="block text-sm">Terms<Textarea className="mt-1" value={terms} onChange={(e) => { setTerms(e.target.value); setDirty(true); }} /></label></div></details>
      </fieldset>
      </details>

      <FormActionBar className="-mx-4 mt-5 flex flex-col gap-2 border-t bg-white px-4 py-3 sm:-mx-6 sm:flex-row sm:flex-wrap sm:px-6">
        {props.canManage && !processing && !invoiced && !checkingZoho && <Button className="h-11" variant="outline" disabled={pending} onClick={() => run(save, "Local quotation saved", true)}>Save draft</Button>}
        {props.canManage && props.quote && !props.quote.hasZohoEstimate && (!sent || dirty) && !processing && !invoiced && props.quote.status !== "conflict" && <Button className="h-11" disabled={pending || !props.configured || !linkedContactId} onClick={() => run(async () => { if (dirty) await save(); unwrap(await syncQuotationUi(props.quote!.id)); }, previouslySent ? "Zoho quotation updated" : synced ? "Zoho draft refreshed" : "Zoho draft created", true)}>{pending ? <RefreshCw className="animate-spin" /> : <ExternalLink />} {previouslySent ? "Update Zoho & refresh PDF" : props.quote.estimateNumber ? "Update Zoho draft & refresh PDF" : "Create Zoho draft & preview"}</Button>}
        {props.canManage && props.quote && props.quote.status === "local_draft" && props.currentOrderStatus === "order_recorded" && !props.quote.hasZohoEstimate && !sent && !previouslySent && !processing && !invoiced && <Button className="h-11" variant="outline" disabled={pending || !props.configured || !linkedContactId} onClick={() => setImportOpen(true)}>Use existing Zoho quote</Button>}
        {!invoiced && props.quote?.hasPdf && !dirty && synced && <><Button className="h-11" variant="outline" onClick={() => openPdf(false)}><ExternalLink /> Preview official quotation</Button><Button aria-label="Download official quotation" className="h-11 w-11" variant="outline" onClick={() => openPdf(true)}><Download /></Button><Button aria-label="Share official quotation" className="h-11 w-11" variant="outline" onClick={sharePdf}><Share2 /></Button></>}
        {props.canManage && !invoiced && !checkingZoho && (!quoteCheck || quoteCheck.identical) && props.quote?.status === "zoho_draft" && !dirty && !previouslySent && <Button className="h-11" onClick={() => setSendOpen(true)}>Confirm quotation sent</Button>}
        {quoteCheck && showRestoreZohoSync && props.quote && <div className="flex w-full flex-col gap-2 sm:w-auto sm:max-w-xl">
          <Button className="h-11" disabled={pending || !props.configured} onClick={() => run(async () => {
            unwrap(await adoptZohoQuotationUi({
              quotationId: props.quote!.id,
              expectedUpdatedAt: quoteCheck.crmRevision,
              remoteFingerprint: quoteCheck.remoteFingerprint,
            }));
          }, "Zoho sync restored", true)}><RefreshCw /> Restore Zoho sync</Button>
          {quoteCheck.warnings.map((warning) => <p key={warning} className="text-xs text-slate-700">{warning}</p>)}
        </div>}
        {showRevisedSendConfirmation && <Button className="h-11" onClick={() => setSendOpen(true)}>Confirm revised quotation sent</Button>}
        {props.canManage && props.quote?.status === "conflict" && !props.quote.hasZohoEstimate && <Button className="h-11" variant="destructive" onClick={() => run(async () => unwrap(await reconcileUncertainQuotationUi(props.quote!.id)), "Zoho checked for the interrupted quotation")}>Check Zoho before retrying creation</Button>}
        {props.canReviewZoho && !invoiced && !checkingZoho && quoteCheck && !quoteCheck.identical && !props.quotationStageComplete && props.quote?.hasZohoEstimate && <Button className="h-11" variant="outline" disabled={pending || dirty || !props.configured} title={dirty ? "Save or discard your draft changes before reviewing" : undefined} onClick={openZohoReview}>Resolve quotation differences</Button>}
        {dirty && props.quote?.hasZohoEstimate && !processing && !invoiced && <p className="w-full text-xs text-slate-700">Save or discard your draft changes before reviewing the Zoho quotation.</p>}
        {props.canManage && processing && <Button className="h-11" variant="outline" disabled={pending} onClick={() => run(async () => unwrap(await recoverStaleQuotationClaimUi(props.quote!.id)), "Zoho operation checked")}>Check Zoho status / resume reconciliation</Button>}
      </FormActionBar>

      {props.versions.length > 1 && <details className="mt-4 text-sm"><summary className="cursor-pointer font-medium text-slate-700">Saved versions ({props.versions.length})</summary><ul className="mt-2 space-y-2 text-slate-500">{props.versions.map((item) => <li key={item.id} className="rounded border p-2">Version {item.version} · {money(item.totalCents)} · {new Date(item.createdAt).toLocaleString("en-SG")}</li>)}</ul></details>}
      {props.history.length > 0 && <details className="mt-4 text-sm"><summary className="cursor-pointer font-medium text-slate-700">Earlier versions ({props.history.length})</summary><ul className="mt-2 space-y-2 text-slate-500">{props.history.map((item) => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-2"><span>Version {item.revision} · {item.estimateNumber ?? "local"} · {money(item.totalCents)} · superseded {item.supersededAt ? new Date(item.supersededAt).toLocaleString("en-SG") : "—"}</span>{item.hasPdf && <span className="flex gap-1"><Button size="sm" variant="outline" onClick={() => openPdf(false, item.id)}>Preview</Button><Button size="sm" variant="outline" onClick={() => openPdf(true, item.id)}>Download</Button></span>}</li>)}</ul></details>}

      <Dialog open={sendOpen} onOpenChange={setSendOpen}><DialogContent className="md:scroll-pb-24"><DialogHeader><DialogTitle>{revisedSend ? "Confirm revised quotation sent" : "Confirm quotation sent"}</DialogTitle><DialogDescription>This records that you sent the already-reviewed PDF. It does not send a message from Zoho.</DialogDescription></DialogHeader><label className="text-sm font-medium">Channel<select className="mt-1 h-11 w-full rounded-md border px-3" value={channel} onChange={(e) => setChannel(e.target.value)}><option>WhatsApp</option><option>Telegram</option><option>Email</option><option>In person</option><option>Other</option></select></label><label className="text-sm font-medium">Note (optional)<Textarea className="mt-1" value={sendNote} onChange={(e) => setSendNote(e.target.value)} /></label><DialogFooter className="md:sticky md:-bottom-4 md:z-10"><Button className="h-11" disabled={pending} onClick={() => run(async () => { unwrap(await confirmQuotationSentUi({ quotationId: props.quote!.id, channel, note: sendNote })); setSendOpen(false); }, "Quotation marked as sent")}>I have sent this quotation</Button></DialogFooter></DialogContent></Dialog>
      <Dialog open={importOpen} onOpenChange={setImportOpen}><DialogContent className="md:scroll-pb-24"><DialogHeader><DialogTitle>Use existing Zoho quotation</DialogTitle><DialogDescription>The Zoho quotation will replace this local draft, its official PDF will be stored, and the order will move to Quotation Sent. The customer and currency must match.</DialogDescription></DialogHeader><label className="text-sm font-medium">Zoho quote number<Input className="mt-1 h-11" placeholder="QT-000001" value={importNumber} onChange={(e) => setImportNumber(e.target.value)} /></label><label className="text-sm font-medium">Sent via<select className="mt-1 h-11 w-full rounded-md border px-3" value={importChannel} onChange={(e) => setImportChannel(e.target.value)}><option>WhatsApp</option><option>Telegram</option><option>Email</option><option>In person</option><option>Other</option></select></label><DialogFooter className="md:sticky md:-bottom-4 md:z-10"><Button className="h-11" disabled={pending || !importNumber.trim()} onClick={() => run(async () => { const result = await importExistingZohoQuotation({ quotationId: props.quote!.id, estimateNumber: importNumber, channel: importChannel, note: "Imported existing Zoho quotation" }); if (!result.ok) throw new Error(result.error); setImportOpen(false); }, "Existing Zoho quotation imported and marked sent")}>Import and mark sent</Button></DialogFooter></DialogContent></Dialog>

      <Dialog open={reviewOpen} onOpenChange={(open) => {
        if (!open && pending) return; // don't dismiss mid-apply
        if (!open) reviewSeq.current += 1; // a late preview response must not repopulate
        setReviewOpen(open);
      }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-4xl">
          <DialogHeader className="border-b p-4 pr-12 text-left">
            <DialogTitle>{review?.invoiced ? "Existing invoice found" : "Which quotation details should be used?"}</DialogTitle>
            <DialogDescription>{review?.invoiced ? "Quotation syncing is closed. Verify the invoice and payment through the order deposit flow." : "Choose where to copy the details. Review your choice, then confirm."}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto p-4">
          {!review && !reviewError && <p className="py-6 text-center text-sm text-slate-500">Loading the current Zoho quotation…</p>}
          {reviewError && <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{reviewError}</p>}
          {review && (() => {
            const differs = (a: string | number | null, b: string | number | null) => String(a ?? "") !== String(b ?? "");
            const field = (label: string, value: ReactNode, changed: boolean) => (
              <div key={label} className="flex justify-between gap-3 py-1.5 text-sm">
                <dt className="shrink-0 text-slate-500">{label}</dt>
                <dd className={`min-w-0 text-right ${changed ? "font-medium text-slate-800" : "text-slate-800"}`}>{value}</dd>
              </div>
            );
            // Rendered text and a normalized comparison key are built from the
            // same fields (incl. description and a canonical discount string)
            // so equal lines don't highlight as changed.
            const crmLine = (line: QuotationLineInput) => ({
              text: `${line.name}${line.description ? ` — ${line.description}` : ""} · ${line.quantity} × ${money(line.rateCents)} · ${line.discountPercent}% off`,
              key: [line.name, line.description, line.quantity, line.rateCents, `${line.discountPercent}%`].join("\u0001"),
            });
            const zohoLine = (line: ZohoReview["zoho"]["lines"][number]) => ({
              text: `${line.name}${line.description ? ` — ${line.description}` : ""} · ${line.quantity} × ${money(line.rateCents)} · ${line.discountText} off`,
              key: [line.name, line.description, line.quantity, line.rateCents, line.discountText].join("\u0001"),
            });
            const crmLines = review.crm.lines.map(crmLine);
            const zohoLines = review.zoho.lines.map(zohoLine);
            const linesDiffer = crmLines.map((line) => line.key).join("\n") !== zohoLines.map((line) => line.key).join("\n");
            return (
              <div className="space-y-4">
                <p className="text-sm text-slate-600">{review.zoho.estimateNumber} · Zoho status: <strong>{review.zoho.status}</strong></p>
                {review.invoiced && <div className="rounded-lg border border-teal-200 bg-teal-50 p-4 text-sm text-teal-950"><h4 className="font-semibold">Review the existing invoice commercial items</h4><p className="mt-2">Compare the current CRM items with this invoice, choose the financial source if needed, then separately confirm the deposit. The historical quotation stays unchanged.</p><Button className="mt-3 h-11" onClick={() => { reviewSeq.current += 1; setReviewOpen(false); void refreshZohoCheck(); }}>Open invoice reconciliation</Button></div>}
                {!review.invoiced && !review.identical && <div className="grid gap-3 sm:grid-cols-2">
                  <button type="button" aria-pressed={reviewChoice === "adopt"} disabled={pending || review.adoptIssues.length > 0} onClick={() => setReviewChoice("adopt")} className={`rounded-lg border-2 p-3 text-left disabled:opacity-60 ${reviewChoice === "adopt" ? "border-teal-600 bg-teal-50" : "border-slate-200"}`}>
                    <span className="block font-semibold">Use Zoho details in CRM</span><span className="mt-1 block text-sm">Copy {money(review.zoho.totalCents)} and quotation details into CRM.{" Nothing is written back to Zoho."}</span>
                    {review.adoptIssues.length > 0 && <span className="mt-2 block text-sm font-medium text-red-800">This option is unavailable: {review.adoptIssues.join(" ")}</span>}
                  </button>
                  <button type="button" aria-pressed={reviewChoice === "overwrite"} disabled={pending || Boolean(review.overwriteBlockedReason)} onClick={() => setReviewChoice("overwrite")} className={`rounded-lg border-2 p-3 text-left disabled:opacity-60 ${reviewChoice === "overwrite" ? "border-red-600 bg-red-50" : "border-slate-200"}`}>
                    <span className="block font-semibold">Overwrite Zoho with CRM</span><span className="mt-1 block text-sm">Replace the Zoho quotation with the saved CRM details ({money(review.crm.totalCents)}). Zoho-only changes will be lost.</span>
                    {review.overwriteBlockedReason && <span className="mt-2 block text-sm font-medium text-red-800">{review.overwriteBlockedReason}</span>}
                  </button>
                </div>}
                {review.invoice && <div className="rounded-lg border bg-slate-50 p-3 text-sm"><h4 className="font-semibold">Current in Zoho · {review.invoice.number}</h4><p className="mt-1">Invoice status: {review.invoice.status}</p><dl className="mt-2 grid grid-cols-2 gap-2">{[["Invoice total", review.invoice.totalCents], ["Paid", review.invoice.paidCents], ["Balance", review.invoice.balanceCents], ["Credits", review.invoice.creditsCents]].map(([label, value]) => <div key={String(label)}><dt className="text-slate-500">{label}</dt><dd>{typeof value === "number" ? money(value) : "Unknown"}</dd></div>)}</dl><p className="mt-2 text-xs">These amounts are read-only. CRM deposit and payment records, order stage and sent history stay unchanged.</p></div>}
                {review.identical && review.adoptIssues.length === 0 && <p className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">The saved CRM quotation and Zoho currently match.</p>}
                <details><summary className="cursor-pointer py-2 text-sm font-medium text-teal-800">Compare quotation details</summary><div className="mt-2 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-lg border border-slate-200 p-3">
                    <h4 className="text-sm font-semibold text-slate-900">Saved in CRM</h4>
                    <dl className="mt-2 divide-y divide-slate-100">
                      {field("Issue date", review.crm.issueDate, differs(review.crm.issueDate, review.zoho.issueDate))}
                      {field("Valid until", review.crm.expiryDate ?? "No expiry", differs(review.crm.expiryDate, review.zoho.expiryDate))}
                      {field("Total", money(review.crm.totalCents), differs(review.crm.totalCents, review.zoho.totalCents))}
                      {field("Notes", <span className="whitespace-pre-wrap">{review.crm.notes || "—"}</span>, differs(review.crm.notes, review.zoho.notes))}
                      {field("Terms", <span className="whitespace-pre-wrap">{review.crm.terms || "—"}</span>, differs(review.crm.terms, review.zoho.terms))}
                    </dl>
                    <ul className={`mt-2 space-y-1 border-t pt-2 text-sm ${linesDiffer ? "text-slate-800" : "text-slate-600"}`}>
                      {crmLines.map((line, index) => <li key={index}>{line.text}</li>)}
                    </ul>
                  </div>
                  <div className="rounded-lg border border-slate-200 p-3">
                    <h4 className="text-sm font-semibold text-slate-900">Zoho · {review.zoho.estimateNumber} <span className="font-normal text-slate-500">({review.zoho.status})</span></h4>
                    {review.zoho.referenceNumber && <p className="mt-0.5 text-xs text-slate-400">Ref: {review.zoho.referenceNumber}</p>}
                    <dl className="mt-2 divide-y divide-slate-100">
                      {field("Issue date", review.zoho.issueDate ?? "—", differs(review.zoho.issueDate, review.crm.issueDate))}
                      {field("Valid until", review.zoho.expiryDate ?? "No expiry", differs(review.zoho.expiryDate, review.crm.expiryDate))}
                      {field("Total", money(review.zoho.totalCents), differs(review.zoho.totalCents, review.crm.totalCents))}
                      {field("Notes", <span className="whitespace-pre-wrap">{review.zoho.notes || "—"}</span>, differs(review.zoho.notes, review.crm.notes))}
                      {field("Terms", <span className="whitespace-pre-wrap">{review.zoho.terms || "—"}</span>, differs(review.zoho.terms, review.crm.terms))}
                    </dl>
                    <ul className={`mt-2 space-y-1 border-t pt-2 text-sm ${linesDiffer ? "text-slate-800" : "text-slate-600"}`}>
                      {zohoLines.map((line, index) => <li key={index}>{line.text}</li>)}
                    </ul>
                  </div>
                </div></details>
                {!review.invoiced && <p className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
                  <strong>Use Zoho details</strong> replaces the saved CRM draft with this Zoho document and refreshes the stored PDF — nothing is sent and nothing is written back to Zoho.{" "}
                  <strong>Overwrite Zoho with CRM</strong> pushes the saved CRM draft to this Zoho quotation and regenerates its PDF — the Zoho-only differences shown above will be lost.
                </p>}
                {!review.invoiced && review.warnings.map((warning) => (
                  <div key={warning} role="alert" className="rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-900">{warning}</div>
                ))}
              </div>
            );
          })()}
          </div>
          <DialogFooter className="m-0 flex-col gap-2 rounded-none border-t bg-white p-4 sm:flex-row">
            <Button className="h-11" variant="outline" disabled={pending} onClick={() => { reviewSeq.current += 1; setReviewOpen(false); }}>Close</Button>
            <Button className="h-11" variant="outline" disabled={pending} onClick={openZohoReview}>Refresh</Button>
            {review && !review.invoiced && !review.identical && <Button className="h-11 whitespace-normal" variant={reviewChoice === "overwrite" ? "destructive" : "default"} disabled={pending || !reviewChoice || (reviewChoice === "adopt" && (review.adoptIssues.length > 0)) || (reviewChoice === "overwrite" && Boolean(review.overwriteBlockedReason))} onClick={() => reviewChoice && applyZohoReview(reviewChoice)}>{pending ? "Applying…" : reviewChoice === "adopt" ? "Confirm: use Zoho details" : reviewChoice === "overwrite" ? "Confirm: overwrite Zoho" : "Choose an option above"}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(preview)} onOpenChange={(open) => { if (!open) setPreview(null); }}>
        <DialogContent className="h-[94dvh] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-[min(96vw,90rem)]">
          <DialogHeader className="border-b px-5 py-4 pr-14">
            <DialogTitle>Official {preview?.kind}</DialogTitle>
            <DialogDescription>
              {preview?.fileName} · PDF generated by Zoho Books.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 bg-slate-100 p-2 sm:p-4">
            {preview && <iframe title={`Official ${preview.kind} preview`} src={preview.url} className="h-full w-full rounded-lg border border-slate-300 bg-white shadow-sm" />}
          </div>
          <DialogFooter className="mx-0 mb-0 rounded-none px-5 py-3">
            <Button variant="outline" onClick={() => preview && window.open(preview.url, "_blank", "noopener,noreferrer")}><ExternalLink /> Open full screen</Button>
            <Button onClick={() => { if (!preview) return; const link = document.createElement("a"); link.href = preview.kind === "invoice" ? `${preview.url}?download=1` : preview.url; link.download = preview.fileName; link.click(); }}><Download /> Download PDF</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
