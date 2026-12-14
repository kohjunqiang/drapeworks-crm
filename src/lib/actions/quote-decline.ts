"use server";
import "server-only";

import { revalidatePath } from "next/cache";
import type { Transaction } from "kysely";

import { requireRole } from "@/lib/auth/require-role";
import type { SessionData } from "@/lib/auth/get-session";
import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { runAtomic } from "@/lib/customers/atomic";
import { loadInvoiceLedger } from "@/lib/invoices/service";
import { loadCurrentCycleJobs } from "@/lib/leads/job-band";
import {
  declineConsequence,
  declineInvoiceReminder,
  declineLedgerRefusal,
  declineRoleRefusal,
  DECLINE_QUOTE_SENDING_MESSAGE,
  planUndecline,
  UNDECLINE_NOT_DECLINED_MESSAGE,
} from "@/lib/orders/decline";
import { writeQuoteDecline, writeQuoteUndecline } from "@/lib/orders/decline-write";
import { actionErrorMessage } from "@/lib/user-facing-error";
import { declineContextSchema, declineQuoteSchema, undeclineQuoteSchema } from "@/lib/validation/quote-decline";

// Phase 18 §C: Decline (owning consultant or admin) on a non-draft
// quote-stage job; Un-decline (admin). Each writes its status note BEFORE the
// order update so the derive trigger attributes the lead move to this actor
// (spec E12). Every refusal is a result object — production redacts throws.

export type DeclineContext =
  | {
      ok: true;
      job: { id: string; displayId: string; declined: boolean };
      consequence: string;
      invoiceReminder: string | null;
      refusal: string | null;
    }
  | { ok: false; error: string };
export type DeclineResult = { ok: true } | { ok: false; error: string };

type Executor = typeof db | Transaction<DB>;

async function loadJob(executor: Executor, orderId: string, lock: boolean) {
  const query = executor.selectFrom("orders")
    .select([
      "id", "display_id", "lead_id", "lead_cycle", "consultant_id", "current_status",
      "stage", "is_draft", "declined_at",
    ])
    .where("id", "=", orderId);
  return lock ? query.forUpdate().executeTakeFirst() : query.executeTakeFirst();
}

/** E-S4: whether one of the job's quotations is mid-send to Zoho. */
async function quotationSending(executor: Executor, orderId: string): Promise<boolean> {
  const row = await executor.selectFrom("order_quotations").select("id")
    .where("order_id", "=", orderId).where("status", "=", "sending").executeTakeFirst();
  return Boolean(row);
}

async function loadLead(executor: Executor, leadId: string | null, lock: boolean) {
  if (!leadId) return null;
  const query = executor.selectFrom("leads")
    .select(["id", "funnel_stage", "cycle", "is_archived", "merged_into_lead_id"])
    .where("id", "=", leadId);
  return (await (lock ? query.forUpdate().executeTakeFirst() : query.executeTakeFirst())) ?? null;
}

type Job = NonNullable<Awaited<ReturnType<typeof loadJob>>>;

/** Role, ownership and stage rules shared by the context read and the write. */
function declineRefusal(session: SessionData, job: Job): string | null {
  return declineRoleRefusal(session.profile.role, session.user.id, job);
}

const notFound = { ok: false as const, error: "Quote not found" };

/** Read for the Decline / Un-decline dialogs: consequence and any refusal. */
export async function getDeclineQuoteContext(input: unknown): Promise<DeclineContext> {
  const session = await requireRole(["consultant", "admin"]);
  const parsed = declineContextSchema.safeParse(input);
  if (!parsed.success) return notFound;
  try {
    const job = await loadJob(db, parsed.data.order_id, false);
    if (!job || job.is_draft) return notFound;
    const lead = await loadLead(db, job.lead_id, false);
    const ledger = await loadInvoiceLedger(job.id);
    if (job.declined_at) {
      const plan = planUndecline(job, lead);
      return {
        ok: true,
        job: { id: job.id, displayId: job.display_id, declined: true },
        consequence: plan.ok ? plan.consequence : plan.error,
        invoiceReminder: null,
        refusal: session.profile.role !== "admin" ? "Only an admin can un-decline a quote." : plan.ok ? null : plan.error,
      };
    }
    const jobs = lead ? await loadCurrentCycleJobs(db, lead.id) : [];
    return {
      ok: true,
      job: { id: job.id, displayId: job.display_id, declined: false },
      consequence: declineConsequence(job, lead, jobs),
      invoiceReminder: declineInvoiceReminder(ledger),
      refusal: declineRefusal(session, job) ?? declineLedgerRefusal(ledger, session.profile.role)
        ?? ((await quotationSending(db, job.id)) ? DECLINE_QUOTE_SENDING_MESSAGE : null),
    };
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not load this quote. Please try again.") };
  }
}

function revalidateJob(orderId: string, leadId: string | null) {
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
  revalidatePath("/leads");
  if (leadId) revalidatePath(`/leads/${leadId}`);
}

export async function declineQuote(input: unknown): Promise<DeclineResult> {
  const session = await requireRole(["consultant", "admin"]);
  const parsed = declineQuoteSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the decline details." };
  const { order_id: orderId, reason, note } = parsed.data;
  let leadId: string | null = null;
  try {
    const outcome = await runAtomic(() => db.transaction().execute(async (trx): Promise<DeclineResult> => {
      // E-S5 lock order, as every other job writer: the job first, then its
      // lead (the derive trigger writes it). Under the job's row lock its
      // lead_id cannot change.
      const job = await loadJob(trx, orderId, true);
      if (!job || job.is_draft) return notFound;
      await loadLead(trx, job.lead_id, true);
      leadId = job.lead_id;
      const refusal = declineRefusal(session, job);
      if (refusal) return { ok: false, error: refusal };
      const ledgerRefusal = declineLedgerRefusal(await loadInvoiceLedger(orderId, trx, true), session.profile.role);
      if (ledgerRefusal) return { ok: false, error: ledgerRefusal };
      // E-S4: the send claim checks declined_at under this same row lock, so
      // refusing here while a send is in flight closes the race both ways.
      if (await quotationSending(trx, orderId)) return { ok: false, error: DECLINE_QUOTE_SENDING_MESSAGE };
      await writeQuoteDecline(trx, { orderId, currentStatus: job.current_status, reason, note, actorId: session.user.id });
      return { ok: true };
    }));
    if (outcome.ok) revalidateJob(orderId, leadId);
    return outcome;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not decline the quote. Please try again.") };
  }
}

export async function undeclineQuote(input: unknown): Promise<DeclineResult> {
  const session = await requireRole(["admin"]);
  const parsed = undeclineQuoteSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the note." };
  const { order_id: orderId, note } = parsed.data;
  let leadId: string | null = null;
  try {
    const outcome = await runAtomic(() => db.transaction().execute(async (trx): Promise<DeclineResult> => {
      // E-S5: the job first, then its lead.
      const job = await loadJob(trx, orderId, true);
      if (!job || job.is_draft) return notFound;
      const lead = await loadLead(trx, job.lead_id, true);
      leadId = job.lead_id;
      if (!job.declined_at) return { ok: false, error: UNDECLINE_NOT_DECLINED_MESSAGE };
      const plan = planUndecline(job, lead);
      if (!plan.ok) return { ok: false, error: plan.error };
      await writeQuoteUndecline(trx, {
        orderId,
        currentStatus: job.current_status,
        note: `[QUOTE UN-DECLINED]${note ? ` ${note}` : ""}`,
        actorId: session.user.id,
        carryToCycle: plan.carryToCycle,
      });
      return { ok: true };
    }));
    if (outcome.ok) revalidateJob(orderId, leadId);
    return outcome;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not un-decline the quote. Please try again.") };
  }
}
