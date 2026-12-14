import type { LegacyQuoteNote } from "@/lib/leads/legacy-quotes";
import { toSgDate } from "@/lib/leads/sg-date";
import { formatSGD } from "@/lib/money";

export type { LegacyQuoteNote };

// PM should-fix 1: Phase 18 moved quoting onto quotes and orders, so the lead
// form no longer shows the imported Latest Quotation Note / Quotation
// Breakdown. They stay readable here (lead_legacy_quotes), read-only.

const SG_DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const sgDay = (value: Date | string) => SG_DAY.format(new Date(`${toSgDate(new Date(value))}T00:00:00Z`));

/** Whether a legacy row has anything worth showing. */
export function hasLegacyQuoteContent(note: LegacyQuoteNote): boolean {
  return note.latestQuoteCents != null || note.quotationSentAt != null || note.quoteValidDays != null
    || Boolean(note.latestQuoteNote?.trim()) || Boolean(note.quotationBreakdown?.trim());
}

export function EarlierQuoteNotes({ notes }: { notes: readonly LegacyQuoteNote[] }) {
  const shown = notes.filter(hasLegacyQuoteContent);
  if (!shown.length) return null;
  return (
    <section aria-label="Earlier quote notes" className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6">
      <h2 className="font-semibold">Earlier quote notes</h2>
      <p className="mt-1 text-xs text-slate-500">Recorded on the lead before quotes moved to the Quotes tab. Read-only.</p>
      <div className="mt-3 space-y-4">
        {shown.map((note, index) => (
          <dl key={note.leadRef ?? `own-${index}`} className="space-y-2 text-sm">
            {note.leadRef ? <p className="text-xs font-medium text-slate-500">From merged lead {note.leadRef}</p> : null}
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              {note.latestQuoteCents != null ? <div><dt className="inline text-slate-500">Latest quote </dt><dd className="inline font-medium tabular-nums">{formatSGD(note.latestQuoteCents)}</dd></div> : null}
              {note.quotationSentAt ? <div><dt className="inline text-slate-500">Sent </dt><dd className="inline">{sgDay(note.quotationSentAt)}</dd></div> : null}
              {note.quoteValidDays != null ? <div><dt className="inline text-slate-500">Valid for </dt><dd className="inline">{note.quoteValidDays} {note.quoteValidDays === 1 ? "day" : "days"}</dd></div> : null}
            </div>
            {note.latestQuoteNote?.trim() ? <div><dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Latest quotation note</dt><dd className="mt-1 whitespace-pre-wrap text-slate-700">{note.latestQuoteNote}</dd></div> : null}
            {note.quotationBreakdown?.trim() ? <div><dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Quotation breakdown</dt><dd className="mt-1 whitespace-pre-wrap text-slate-700">{note.quotationBreakdown}</dd></div> : null}
          </dl>
        ))}
      </div>
    </section>
  );
}
