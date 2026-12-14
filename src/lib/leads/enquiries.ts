import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { latestQuotationJoin, quoteDateFacts, quoteSentAtSql } from "@/lib/orders/quote-facts";
import { todayInSingapore, toSgDate, type SgDate } from "./sg-date";

// Phase 18 §B / UI items 8 and 10: a lead's jobs grouped by enquiry, and the
// earlier enquiries shown collapsed on the lead page (dates, jobs, how each
// ended, the reopened/merged note, that enquiry's interactions). The main
// timeline shows the current enquiry only.

export type EnquiryJob = {
  id: string;
  displayId: string;
  cycle: number | null;
  stage: string;
  currentStatus: string;
  productLine: string;
  consultantId: string | null;
  totalCents: number;
  sentAt: SgDate | null;
  validUntil: SgDate | null;
  declinedReason: string | null;
  createdAt: string;
};

type Executor = Kysely<DB> | Transaction<DB>;

/** Every non-draft job of the lead with its latest quotation (one query). */
export async function loadLeadJobs(executor: Executor, leadId: string, validDaysDefault: number): Promise<EnquiryJob[]> {
  const rows = await sql<{
    id: string; display_id: string; lead_cycle: number | null; stage: string; current_status: string;
    product_line: string; consultant_id: string | null; total_cents: number | string | null;
    sent_at: Date | null; expiry_date: string | null; declined_reason: string | null; created_at: Date;
  }>`
    select o.id, o.display_id, o.lead_cycle, o.stage, o.current_status::text as current_status,
           o.product_line::text as product_line, o.consultant_id, o.declined_reason::text as declined_reason, o.created_at,
           coalesce(q.quoted_total_cents, o.price_quoted_cents) as total_cents,
           ${quoteSentAtSql} as sent_at,
           q.expiry_date::text as expiry_date
      from public.orders o
      ${latestQuotationJoin}
     where o.lead_id = ${leadId}::uuid and not o.is_draft
     order by o.created_at asc, o.id asc
  `.execute(executor);
  const today = todayInSingapore();
  return rows.rows.map((row) => {
    const dates = quoteDateFacts(row.current_status, { sentAt: row.sent_at, expiryDate: row.expiry_date }, validDaysDefault, today);
    return {
      id: row.id,
      displayId: row.display_id,
      cycle: row.lead_cycle,
      stage: row.stage,
      currentStatus: row.current_status,
      productLine: row.product_line,
      consultantId: row.consultant_id,
      totalCents: Number(row.total_cents ?? 0),
      sentAt: dates.sentOn,
      validUntil: dates.validUntil,
      declinedReason: row.declined_reason,
      createdAt: new Date(row.created_at).toISOString(),
    };
  });
}

export type EnquiryEvent = { cycle: number | null; kind: string; to_stage: string; from_stage: string | null; changed_at: Date | string; note: string | null };
export type EnquiryInteraction = { id: string; cycle: number | null; occurred_at: Date | string };

export type EarlierEnquiry<I extends EnquiryInteraction = EnquiryInteraction> = {
  cycle: number;
  from: SgDate | null;
  to: SgDate | null;
  /** The stage the enquiry ended in (Won, Lost, …), when known. */
  ended: string | null;
  /** "Reopened …" / "Merged …" note explaining how the next enquiry began. */
  note: string | null;
  jobs: EnquiryJob[];
  interactions: I[];
};

const sgDate = (value: Date | string) => toSgDate(new Date(value));
// Rows written before stamping (expand window) count as enquiry 1.
const cycleOf = (cycle: number | null) => cycle ?? 1;

/**
 * Earlier enquiries (1 … current − 1), newest first. An enquiry ended either
 * by a merge (the `merged` event stamped with that enquiry) or by the reopen
 * that started the next one (the `reopened` event of enquiry + 1, which
 * carries the stage the lead ended in, spec E5).
 */
export function buildEarlierEnquiries<I extends EnquiryInteraction>(
  currentCycle: number,
  events: readonly EnquiryEvent[],
  interactions: readonly I[],
  jobs: readonly EnquiryJob[],
): EarlierEnquiry<I>[] {
  const out: EarlierEnquiry<I>[] = [];
  for (let cycle = currentCycle - 1; cycle >= 1; cycle -= 1) {
    const cycleEvents = events.filter((event) => cycleOf(event.cycle) === cycle);
    const cycleInteractions = interactions.filter((item) => cycleOf(item.cycle) === cycle);
    const cycleJobs = jobs.filter((job) => cycleOf(job.cycle) === cycle);
    const merged = cycleEvents.find((event) => event.kind === "merged") ?? null;
    const reopened = events.find((event) => event.kind === "reopened" && cycleOf(event.cycle) === cycle + 1) ?? null;
    const lastStage = [...cycleEvents]
      .filter((event) => event.kind === "stage")
      .sort((a, b) => new Date(a.changed_at).getTime() - new Date(b.changed_at).getTime())
      .at(-1) ?? null;
    const instants = [
      ...cycleEvents.filter((event) => event.kind !== "merged").map((event) => event.changed_at),
      ...cycleInteractions.map((item) => item.occurred_at),
      ...cycleJobs.map((job) => job.createdAt),
    ].map((value) => new Date(value).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
    const ended = merged?.to_stage ?? reopened?.to_stage ?? lastStage?.to_stage ?? null;
    const note = merged
      ? merged.note
      : reopened
        ? `Reopened ${sgDate(reopened.changed_at)}${reopened.note ? ` — ${reopened.note}` : ""}`
        : null;
    out.push({
      cycle,
      from: instants.length ? toSgDate(new Date(instants[0])) : null,
      to: reopened ? sgDate(reopened.changed_at) : instants.length ? toSgDate(new Date(instants[instants.length - 1])) : null,
      ended,
      note,
      jobs: cycleJobs,
      interactions: cycleInteractions,
    });
  }
  return out;
}

/** "12 Mar – 02 May 2026" for an enquiry summary line. */
export function enquiryDateRange(from: SgDate | null, to: SgDate | null): string {
  const fmt = (value: SgDate, withYear: boolean) => new Intl.DateTimeFormat("en-GB", {
    day: "2-digit", month: "short", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00Z`));
  if (!from && !to) return "No dates";
  if (!from || !to || from === to) return fmt((from ?? to)!, true);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${fmt(from, !sameYear)} – ${fmt(to, true)}`;
}
