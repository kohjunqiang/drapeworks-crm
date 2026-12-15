"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, X } from "lucide-react";
import { z } from "zod";

import { DeclineQuoteDialog } from "@/components/orders/decline-quote-dialog";
import { useLeadBulkSelection } from "@/components/leads/bulk-selection";
import { LEAD_UNDO_TTL_MS, leadBulkUndoSchema, type LeadBulkActionResult, type LeadBulkUndoInput } from "@/lib/validation/lead-batch";

const SUCCESS_WINDOW_MS = 8000;
const STORAGE_KEY = "drapeworks:lead-bulk-results";

const leadIdentitySchema = z.object({ name: z.string().optional(), lead_ref: z.string().optional() });
const skippedLeadSchema = leadIdentitySchema.extend({
  id: z.string(),
  message: z.string(),
  quoteDeclined: z.boolean().optional(),
  job: z.object({
    id: z.string().uuid(),
    display_id: z.string(),
    kind: z.enum(["quote", "order"]),
    can_decline: z.boolean().optional(),
  }).optional(),
});
const noticeSchema = z.object({
  id: z.string(),
  summary: z.string(),
  error: z.string().optional(),
  skipped: z.array(skippedLeadSchema),
  undo: z.object({
    expiresAt: z.number(),
    input: leadBulkUndoSchema,
    identities: z.record(z.string(), leadIdentitySchema),
  }).optional(),
  undoOutcome: z.object({ restored: z.number(), skipped: z.number() }).optional(),
  expiresAt: z.number().optional(),
  restoring: z.boolean(),
});

type BulkNotice = z.infer<typeof noticeSchema>;
type LeadIdentity = z.infer<typeof leadIdentitySchema>;
export type BulkUndo = NonNullable<BulkNotice["undo"]>;

function currentNotices(notices: BulkNotice[], now: number): BulkNotice[] {
  return notices.flatMap(notice => {
    if (notice.expiresAt !== undefined && notice.expiresAt <= now) return [];
    return [notice.undo && notice.undo.expiresAt <= now ? { ...notice, undo: undefined } : notice];
  });
}

function readNotices(actorId: string): BulkNotice[] {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const saved = z.object({ actorId: z.string(), notices: z.array(noticeSchema) }).safeParse(JSON.parse(raw));
    if (saved.success && saved.data.actorId === actorId) return saved.data.notices;
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch { /* Recovery remains available in memory when storage is blocked. */ }
  return [];
}

/** Store display text and opaque server-issued tokens, never form inputs or remarks. */
export function useLeadBulkNotices(actorId: string) {
  const [notices, setNotices] = useState<BulkNotice[]>([]);
  const noticesRef = useRef<BulkNotice[] | null>(null);

  const update = useCallback((change: (previous: BulkNotice[]) => BulkNotice[]) => {
    const current = noticesRef.current ?? readNotices(actorId);
    const next = currentNotices(change(current), Date.now());
    noticesRef.current = next;
    setNotices(next);
    try {
      if (next.length) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ actorId, notices: next }));
      else window.sessionStorage.removeItem(STORAGE_KEY);
    } catch { /* Recovery remains available in memory when storage is blocked. */ }
  }, [actorId]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => update(previous => previous));
    return () => window.cancelAnimationFrame(frame);
  }, [update]);

  useEffect(() => {
    const expiresAt = Math.min(...notices.flatMap(notice => [notice.expiresAt ?? Infinity, notice.undo?.expiresAt ?? Infinity]));
    if (!Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(() => update(previous => previous), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [notices, update]);

  function record(label: string, result: LeadBulkActionResult, identities: Record<string, LeadIdentity> = {}) {
    const restoring = result.operation === "undo";
    const now = Date.now();
    const expiresAt = now + SUCCESS_WINDOW_MS;
    const skipped = result.results.flatMap(row => row.status === "skipped" ? [{
      id: row.id,
      name: row.name ?? identities[row.id]?.name,
      lead_ref: row.lead_ref ?? identities[row.id]?.lead_ref,
      message: row.job?.kind === "quote" ? row.message.replace(/ Decline the quote to mark it lost\.$/, "") : row.message,
      job: row.job,
    }] : []);
    const updated = result.results.filter(row => row.status === "updated");
    const verb = restoring ? "restored" : "updated";
    const count = result.updated_count;
    const warning = !result.ok || result.skipped_count > 0 || count === 0;
    const summary = !result.ok && !result.results.length
      ? `${label} · Result unavailable`
      : warning
      ? `${label} · ${count} ${verb} · ${result.skipped_count} skipped`
      : `${label} · ${count} lead${count === 1 ? "" : "s"} ${verb}`;
    const targets = updated.flatMap(row => row.undo_token ? [{ id: row.id, undo_token: row.undo_token }] : []);
    const input: LeadBulkUndoInput = { kind: "undo", leads: targets };
    const undo = !restoring && targets.length ? {
      expiresAt: warning ? Math.min(...updated.map(row => row.undo_expires_at ?? now + LEAD_UNDO_TTL_MS)) : expiresAt,
      input,
      identities: Object.fromEntries(updated.map(row => [row.id, { name: row.name, lead_ref: row.lead_ref }])),
    } : undefined;
    const notice: BulkNotice = {
      id: window.crypto.randomUUID(), summary, skipped, restoring, undo,
      error: result.error,
      expiresAt: warning ? undefined : expiresAt,
    };
    update(previous => [notice, ...previous]);
  }

  function dismiss(id: string) {
    update(previous => previous.filter(notice => notice.id !== id));
  }

  function settleUndo(id: string, attempted: BulkUndo, result: LeadBulkActionResult) {
    // A lost response doesn't tell us which tokens the server consumed.
    if (!result.ok && !result.results.length) return;
    const completed = new Set(result.results.map(row => row.id));
    const retry = result.ok ? [] : attempted.input.leads.filter(lead => !completed.has(lead.id));
    const undo = retry.length ? { ...attempted, input: { ...attempted.input, leads: retry } } : undefined;
    update(previous => previous.flatMap(notice => {
      if (notice.id !== id) return [notice];
      if (notice.expiresAt !== undefined && !undo) return [];
      return [{
        ...notice,
        undo,
        undoOutcome: {
          restored: (notice.undoOutcome?.restored ?? 0) + result.updated_count,
          skipped: (notice.undoOutcome?.skipped ?? 0) + result.skipped_count,
        },
      }];
    }));
  }

  function markDeclined(quoteId: string) {
    update(previous => previous.map(notice => ({
      ...notice,
      skipped: notice.skipped.map(lead => lead.job?.kind === "quote" && lead.job.id === quoteId
        ? { ...lead, quoteDeclined: true, job: { ...lead.job, can_decline: false } }
        : lead),
    })));
  }

  return { notices, record, dismiss, settleUndo, markDeclined };
}

const ACTION = "inline-flex min-h-11 items-center rounded px-1 font-semibold text-teal-800 hover:underline focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50";

export function BulkResultToasts({ notices, hidden, onDismiss, onUndo, undoDisabled, onDeclined }: {
  notices: BulkNotice[];
  hidden: boolean;
  onDismiss: (id: string) => void;
  onUndo: (id: string, undo: BulkUndo) => void;
  undoDisabled: (undo: BulkUndo) => boolean;
  onDeclined: (quoteId: string) => void;
}) {
  const selection = useLeadBulkSelection();
  const [decline, setDecline] = useState<{ id: string; displayId: string } | null>(null);
  const declineButton = useRef<HTMLButtonElement | null>(null);
  const declineCompleted = useRef(false);

  return <>
    <div
      hidden={hidden}
      aria-live="polite"
      aria-relevant="additions"
      className="pointer-events-auto absolute inset-x-3 bottom-full mb-2 max-h-[min(45dvh,24rem)] space-y-2 overflow-y-auto overscroll-contain rounded-xl p-1 empty:pointer-events-none sm:inset-x-auto sm:right-5 sm:w-96"
    >
      {notices.map(notice => {
        const warning = notice.expiresAt === undefined;
        const Icon = warning ? AlertTriangle : Check;
        const undo = notice.undo;
        return <section key={notice.id} className={`rounded-xl px-4 py-2 text-sm shadow-lg ring-1 ${warning ? "bg-white ring-amber-300" : "bg-emerald-50 ring-emerald-200"}`}>
          <div className="flex min-h-11 items-center gap-2">
            <Icon size={16} className={`shrink-0 ${warning ? "text-amber-600" : "text-emerald-700"}`} aria-hidden="true"/>
            <p className="min-w-0 flex-1 font-medium text-slate-900">{notice.undoOutcome ? `Original result · ${notice.summary}` : notice.summary}</p>
            {undo && <button type="button" className={ACTION} disabled={undoDisabled(undo)} onClick={() => onUndo(notice.id, undo)}>Undo</button>}
            {warning && <button type="button" className="inline-flex size-11 shrink-0 items-center justify-center rounded text-slate-500 hover:text-slate-900 focus-visible:outline-2" onClick={() => onDismiss(notice.id)} aria-label="Dismiss bulk result"><X size={16} aria-hidden="true"/></button>}
          </div>
          {notice.undoOutcome && <p className="mb-2 text-xs font-medium text-slate-700">{undo ? "Undo so far" : "Undo"} · {notice.undoOutcome.restored} restored · {notice.undoOutcome.skipped} skipped</p>}
          {notice.error && <p className="mb-2 text-xs text-amber-900">{notice.error}</p>}
          {notice.skipped.length > 0 && <ul className="mb-2 space-y-1.5 border-t border-amber-100 pt-2" aria-label="Skipped leads">
            {notice.skipped.map(({ id, name, lead_ref, job, message, quoteDeclined }) => <li key={id} className="rounded-lg bg-amber-50 px-2.5 py-2 text-xs text-amber-900">
              <strong>{name ? `${name}${lead_ref ? ` (${lead_ref})` : ""}` : lead_ref ?? `Lead ${id}`}</strong> was {notice.restoring ? "not restored" : "not changed"}. {quoteDeclined && job ? `It followed quote ${job.display_id}, which was later declined.` : message}
              {job && <div className="mt-1 flex flex-wrap gap-2">
                <Link href={`/orders/${job.id}`} className={ACTION}>Open {job.display_id}</Link>
                {job.kind === "quote" && job.can_decline && <button type="button" className={ACTION} disabled={selection?.busy || selection?.gridActive} onClick={event => {
                  if (selection && !selection.beginWrite()) return;
                  declineCompleted.current = false;
                  declineButton.current = event.currentTarget;
                  setDecline({ id: job.id, displayId: job.display_id });
                }}>Decline quote…</button>}
              </div>}
            </li>)}
          </ul>}
        </section>;
      })}
    </div>
    {decline && <DeclineQuoteDialog
      quotes={[decline]}
      variant="none"
      open
      onDeclined={() => {
        declineCompleted.current = true;
        onDeclined(decline.id);
        selection?.finishWrite();
      }}
      onOpenChange={open => {
        if (open) return;
        setDecline(null);
        window.requestAnimationFrame(() => {
          if (!declineCompleted.current) selection?.finishWrite(false);
          declineButton.current?.focus();
        });
      }}
    />}
  </>;
}
