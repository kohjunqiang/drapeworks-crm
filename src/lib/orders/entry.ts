import "server-only";

import { randomBytes } from "node:crypto";
import { sql, type Kysely, type Transaction } from "kysely";

import type { DB, LeadSource } from "@/lib/db/schema";
import { todayInSingapore, toSgDate } from "@/lib/leads/sg-date";
import { EntryRefusalError } from "./entry-error";
import { entryDecision, sameLineDecision, type EntryLead, type ProductLine } from "./entry-rules";

// Phase 18 §C: every new consultation job attaches to the customer's lead.
// The action resolves the customer first (resolveOrderCustomer), then this
// step picks the enquiry the job joins — or refuses with an offer the form can
// act on (Reopen, Add/New, same-line confirmation) without losing its input.

export { EntryRefusalError } from "./entry-error";

type Executor = Kysely<DB> | Transaction<DB>;

const leadRef = () => `MN-${Date.now()}-${randomBytes(3).toString("hex")}`;

/** The entry facts for a set of live leads, in two queries. */
export async function loadEntryLeads(executor: Executor, leadIds: readonly string[]): Promise<Map<string, EntryLead>> {
  const ids = [...new Set(leadIds)];
  if (!ids.length) return new Map();
  // Phase 18D: the customer is the lead's identity.
  const leads = await executor.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .select(["leads.id", "leads.lead_ref", "customers.name as customer_name", "leads.funnel_stage", "leads.cycle"])
    .where("leads.id", "in", ids).execute();
  const jobs = await sql<{ lead_id: string; display_id: string; product_line: ProductLine; stage: string; ordered_at: Date | null; created_at: Date }>`
    select o.lead_id, o.display_id, o.product_line::text as product_line, o.stage, o.created_at,
           (select min(e.created_at) from public.order_status_events e
             where e.order_id = o.id and e.status = 'deposit_received') as ordered_at
      from public.orders o
      join public.leads l on l.id = o.lead_id
     where o.lead_id = any(${ids}::uuid[])
       and o.lead_cycle = l.cycle
       and not o.is_draft
       and o.stage in ('quote', 'order')
     order by o.created_at desc, o.id desc
  `.execute(executor);
  return new Map(leads.map((lead) => {
    const own = jobs.rows.filter((job) => job.lead_id === lead.id);
    const order = own.find((job) => job.stage === "order") ?? null;
    return [lead.id, {
      leadId: lead.id,
      leadRef: lead.lead_ref,
      customerName: lead.customer_name,
      funnelStage: lead.funnel_stage,
      cycleOrder: order ? { displayId: order.display_id, orderedOn: toSgDate(new Date(order.ordered_at ?? order.created_at)) } : null,
      liveJobs: own.map((job) => ({ displayId: job.display_id, productLine: job.product_line })),
    }];
  }));
}

/** Each customer's live lead (at most one), with its entry facts. */
export async function loadEntryLeadsByCustomer(executor: Executor, customerIds: readonly string[]): Promise<Map<string, EntryLead>> {
  const ids = [...new Set(customerIds)];
  if (!ids.length) return new Map();
  const rows = await executor.selectFrom("leads").select(["id", "customer_id"])
    .where("customer_id", "in", ids).where("is_archived", "=", false).where("merged_into_lead_id", "is", null)
    .execute();
  const entries = await loadEntryLeads(executor, rows.map((row) => row.id));
  return new Map(rows.flatMap((row) => {
    const entry = entries.get(row.id);
    return row.customer_id && entry ? [[row.customer_id, entry] as const] : [];
  }));
}

/** The job a repeated submit already created (consultation idempotency key). */
export async function findSubmittedJob(executor: Executor, submissionKey: string | undefined): Promise<string | null> {
  if (!submissionKey) return null;
  const row = await executor.selectFrom("orders").select("id").where("submission_key", "=", submissionKey).executeTakeFirst();
  return row?.id ?? null;
}

/** Room and window ids of an existing job, in form order (for a repeated photo-upload submit). */
export async function loadJobRoomIds(executor: Executor, orderId: string, productLine: ProductLine): Promise<{ roomIds: string[]; windowIds: string[][] }> {
  const rooms = await executor.selectFrom("rooms").select("id").where("order_id", "=", orderId).orderBy("position").execute();
  if (productLine === "mesh") return { roomIds: rooms.map((room) => room.id), windowIds: rooms.map(() => []) };
  const windows = rooms.length
    ? await executor.selectFrom("windows").select(["id", "room_id"]).where("room_id", "in", rooms.map((room) => room.id)).orderBy("position").execute()
    : [];
  return { roomIds: rooms.map((room) => room.id), windowIds: rooms.map((room) => windows.filter((win) => win.room_id === room.id).map((win) => win.id)) };
}

/** Whether a unique violation is the submission-key index (a concurrent repeat submit). */
export function isSubmissionKeyConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null
    && (error as { code?: string }).code === "23505"
    && String((error as { constraint?: string }).constraint ?? "").includes("submission_key");
}

export type JobLeadInput = {
  customerId: string;
  /** Set on the "From a lead" entry (lead or appointment picked). */
  leadId: string | null;
  userId: string;
  customerName: string;
  mobile: string | null;
  enquiryChoice?: "add" | null;
  /** Walk-in Lead source (UI 15); default Other. */
  leadSource?: LeadSource | null;
  productLine: ProductLine;
  /** Same-line confirmation applies to submitted (non-draft) jobs. */
  isDraft: boolean;
  confirmSameLine?: boolean;
};

/**
 * The lead (and so the enquiry) a new job joins. Refuses with an offer when
 * the enquiry is closed (Reopen), Won (Add / New enquiry), or already has a
 * live job of this product line (confirmation). A customer with no live lead
 * — a genuinely new walk-in — gets one at Send Quotation, owned by and
 * assigned to the creator, due today.
 */
export async function resolveJobLead(trx: Transaction<DB>, input: JobLeadInput): Promise<string> {
  let leadId = input.leadId;
  if (!leadId) {
    const live = await trx.selectFrom("leads").select("id")
      .where("customer_id", "=", input.customerId).where("is_archived", "=", false).where("merged_into_lead_id", "is", null)
      .forUpdate().executeTakeFirst();
    leadId = live?.id ?? null;
  }
  if (!leadId) {
    const customer = await trx.selectFrom("customers").select("telegram_chat_id").where("id", "=", input.customerId).executeTakeFirst();
    // Phase 18D: the customer is the lead's identity, so the lead stores no
    // name, mobile or Telegram chat.
    const created = await trx.insertInto("leads").values({
      lead_ref: leadRef(),
      customer_id: input.customerId,
      first_initiated_at: new Date(),
      // Required by the schema; the before-insert trigger derives the value.
      lead_status: "Active",
      contact_channel: customer?.telegram_chat_id ? "Telegram" : "Other",
      source: input.leadSource ?? "Other",
      // The new job is a draft quote, so the lead starts in its band.
      funnel_stage: "Send Quotation",
      next_action_date: todayInSingapore(),
      owner_id: input.userId,
      assigned_consultant_id: input.userId,
    }).returning("id").executeTakeFirstOrThrow();
    return created.id;
  }
  const lead = (await loadEntryLeads(trx, [leadId])).get(leadId);
  if (!lead) throw new EntryRefusalError("This lead is no longer available.", { kind: "reopen", leadId, leadRef: "", customerName: input.customerName, stage: "" });
  const entry = entryDecision(lead, input.enquiryChoice, todayInSingapore());
  if (!entry.ok) throw new EntryRefusalError(entry.error, entry.offer);
  if (!input.isDraft) {
    const same = sameLineDecision(lead, input.productLine, input.confirmSameLine);
    if (!same.ok) throw new EntryRefusalError(same.error, same.offer);
  }
  return leadId;
}

/**
 * E-S2: submitting a draft (is_draft true → false). A draft is stamped into
 * the enquiry that was current when it was first saved, and the entry rules
 * ignore drafts — so the moment it becomes a real quote it gets the decision
 * a new job gets (closed lead → Reopen offer, Won → Add / New enquiry, a
 * second same-line quote → confirm) and is restamped into the lead's current
 * cycle. Call it under the order's row lock and BEFORE the is_draft write, so
 * the draft is not counted as its own same-line quote. A refusal throws
 * EntryRefusalError: the transaction rolls back and the form keeps its input.
 */
export async function finaliseDraftJobLead(trx: Transaction<DB>, orderId: string, input: Omit<JobLeadInput, "isDraft">): Promise<string> {
  const leadId = await resolveJobLead(trx, { ...input, isDraft: false });
  const lead = await trx.selectFrom("leads").select("cycle").where("id", "=", leadId).executeTakeFirstOrThrow();
  await trx.updateTable("orders").set({ lead_id: leadId, lead_cycle: lead.cycle }).where("id", "=", orderId).execute();
  return leadId;
}
