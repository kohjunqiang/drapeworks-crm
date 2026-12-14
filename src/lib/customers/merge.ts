import { sql, type Transaction, type UpdateObject } from "kysely";

import type { DB, JsonObject } from "../db/schema";
import { UserFacingError } from "../user-facing-error";
import { lockIdentityKeys } from "./identity";
import { mobileKey } from "./identity-key";
import { mergeLeadsIntoCycles } from "./lead-merge";
import { lockedSurvivorLeadId, MERGE_SURVIVOR_LOCKED_MESSAGE } from "./merge-survivor";

type Trx = Transaction<DB>;

/** Phase 18 §A / G: one customer's live lead (its current enquiry). */
export type MergeEnquiry = {
  customerId: string;
  leadId: string;
  leadRef: string;
  funnelStage: string;
  cycle: number;
  open: boolean;
  hasScheduledAppointment: boolean;
  liveQuoteDisplayIds: string[];
};

export type MergePlan = {
  aId: string;
  bId: string;
  survivorId: string;
  loserId: string;
  survivorName: string;
  loserName: string;
  survivorMobile: string | null;
  loserMobile: string | null;
  survivorZohoContactId: string | null;
  loserZohoContactId: string | null;
  survivorJobCount: number;
  loserJobCount: number;
  survivorHasOpenLead: boolean;
  loserHasOpenLead: boolean;
  leadIds: string[];
  leadRefs: string[];
  orderIds: string[];
  orderDisplayIds: string[];
  appointmentIds: string[];
  appointmentCount: number;
  /** Both customers' live leads; two of them merge into enquiries of one lead. */
  enquiries: MergeEnquiry[];
  /** The enquiry that survives unless an admin picks the other one. */
  defaultSurvivorLeadId: string | null;
  refusal: string | null;
  fingerprint: string;
};

export type ExecuteMergeResult = {
  survivorId: string;
  loserId: string;
  /** Phase 18: the lead that kept the other as earlier enquiries, if two merged. */
  survivorLeadId: string | null;
  /** Moved appointments still scheduled: the only ones Calendar re-syncs. */
  scheduledAppointmentIds: string[];
  moved: {
    leadIds: string[];
    orderIds: string[];
    appointmentIds: string[];
  };
};

type CustomerForMerge = {
  id: string;
  name: string;
  mobile: string | null;
  mobile_key: string | null;
  telegram_chat_id: string | null;
  email: string | null;
  merged_into_id: string | null;
  created_at: Date;
};

type LockedCustomer = CustomerForMerge & { identity_suppressed: boolean };

async function zohoContacts(
  trx: Trx,
  customerIds: string[],
): Promise<Map<string, string>> {
  if (customerIds.length === 0) return new Map();
  const rows = await trx
    .selectFrom("customer_zoho_links")
    .select(["customer_id", "zoho_contact_id"])
    .where("customer_id", "in", customerIds)
    .execute();
  return new Map(rows.map((row) => [row.customer_id, row.zoho_contact_id]));
}

async function financialContacts(
  trx: Trx,
  customerIds: string[],
): Promise<string[]> {
  if (customerIds.length === 0) return [];
  const result = await sql<{ contact: string }>`
    select distinct contact from (
      select q.zoho_contact_id as contact
        from public.order_quotations q
        join public.orders o on o.id = q.order_id
       where o.customer_id = any(${customerIds}::uuid[])
         and q.zoho_contact_id is not null
      union
      select l.customer_id as contact
        from public.order_invoice_ledger l
        join public.orders o on o.id = l.order_id
       where o.customer_id = any(${customerIds}::uuid[])
         and l.customer_id is not null
    ) contacts
    order by contact
  `.execute(trx);
  return result.rows.map((row) => row.contact);
}

function makeFingerprint(plan: Omit<MergePlan, "fingerprint">): string {
  return JSON.stringify({
    survivorId: plan.survivorId,
    loserId: plan.loserId,
    survivorZohoContactId: plan.survivorZohoContactId,
    loserZohoContactId: plan.loserZohoContactId,
    survivorJobCount: plan.survivorJobCount,
    loserJobCount: plan.loserJobCount,
    survivorHasOpenLead: plan.survivorHasOpenLead,
    loserHasOpenLead: plan.loserHasOpenLead,
    leadIds: plan.leadIds,
    orderIds: plan.orderIds,
    appointmentIds: plan.appointmentIds,
    enquiries: plan.enquiries,
    refusal: plan.refusal,
  });
}

/** Build the merge preview and refusal decision without mutating anything. */
export async function planMerge(trx: Trx, aId: string, bId: string): Promise<MergePlan> {
  if (aId === bId) throw new UserFacingError("Choose two different customers to merge.");
  const ids = [aId, bId].sort();
  const customers = await trx
    .selectFrom("customers")
    .select(["id", "name", "mobile", "mobile_key", "telegram_chat_id", "email", "merged_into_id", "created_at"])
    .where("id", "in", ids)
    .execute() as CustomerForMerge[];
  const a = customers.find((customer) => customer.id === aId);
  const b = customers.find((customer) => customer.id === bId);
  if (!a || !b) throw new UserFacingError("One of these customers is no longer available.");

  const [links, leads, orders, appointments] = await Promise.all([
    zohoContacts(trx, ids),
    trx
      .selectFrom("leads")
      .select(["id", "lead_ref", "customer_id", "lead_status", "is_archived", "merged_into_lead_id", "funnel_stage", "cycle", "created_at", "last_contact_at"])
      .where("customer_id", "in", ids)
      .orderBy("created_at", "asc")
      .execute(),
    trx
      .selectFrom("orders")
      .select(["id", "display_id", "customer_id"])
      .where("customer_id", "in", ids)
      .orderBy("created_at", "asc")
      .execute(),
    trx
      .selectFrom("appointments")
      .select(["id", "customer_id"])
      .where("customer_id", "in", ids)
      .orderBy("created_at", "asc")
      .execute(),
  ]);

  const countJobs = (id: string) => orders.filter((order) => order.customer_id === id).length;
  const aJobs = countJobs(aId);
  const bJobs = countJobs(bId);
  const aZoho = links.get(aId) ?? null;
  const bZoho = links.get(bId) ?? null;

  let survivor = a;
  let loser = b;
  if (!aZoho && bZoho) {
    survivor = b;
    loser = a;
  } else if (!aZoho && !bZoho && (bJobs > aJobs || (bJobs === aJobs && b.created_at < a.created_at))) {
    survivor = b;
    loser = a;
  }

  const survivorZoho = links.get(survivor.id) ?? null;
  const loserZoho = links.get(loser.id) ?? null;
  const loserLeads = leads.filter((lead) => lead.customer_id === loser.id);
  const loserOrders = orders.filter((order) => order.customer_id === loser.id);
  const loserAppointments = appointments.filter((appointment) => appointment.customer_id === loser.id);
  const hasOpenLead = (id: string) => leads.some((lead) =>
    lead.customer_id === id && !lead.is_archived && (lead.lead_status === "Active" || lead.lead_status === "Unresponsive")
  );

  // Phase 18 §A: each customer has at most one live lead. When both do, the
  // merge folds them into enquiries of one lead (lead-merge.ts, the same
  // rules as repair step 3).
  const liveLeads = leads.filter((lead) => !lead.is_archived && !lead.merged_into_lead_id);
  const liveIds = liveLeads.map((lead) => lead.id);
  const [scheduledRows, quoteRows] = liveIds.length ? await Promise.all([
    trx.selectFrom("appointments").select("lead_id")
      .where("lead_id", "in", liveIds).where("status", "=", "scheduled").execute(),
    trx.selectFrom("orders").select(["lead_id", "display_id"])
      .innerJoin("leads", "leads.id", "orders.lead_id")
      .where("orders.lead_id", "in", liveIds)
      .where("orders.stage", "=", "quote").where("orders.is_draft", "=", false)
      .where(sql<boolean>`orders.lead_cycle = leads.cycle`)
      .orderBy("orders.created_at").execute(),
  ]) : [[], []];
  const enquiries: MergeEnquiry[] = [aId, bId].flatMap((customerId) => liveLeads
    .filter((lead) => lead.customer_id === customerId)
    .map((lead) => ({
      customerId,
      leadId: lead.id,
      leadRef: lead.lead_ref,
      funnelStage: lead.funnel_stage,
      cycle: lead.cycle,
      open: lead.lead_status === "Active" || lead.lead_status === "Unresponsive",
      hasScheduledAppointment: scheduledRows.some((row) => row.lead_id === lead.id),
      liveQuoteDisplayIds: quoteRows.filter((row) => row.lead_id === lead.id).map((row) => row.display_id),
    })));
  const defaultSurvivorLeadId = defaultSurvivingEnquiry(liveLeads, survivor.id);

  let refusal: string | null = null;
  if (enquiries.length === 2 && enquiries.every((enquiry) => enquiry.hasScheduledAppointment)) {
    refusal = "Both customers' leads have a scheduled appointment. Cancel or complete one before merging them.";
  }
  if (a.merged_into_id || b.merged_into_id) {
    refusal = "One of these customers has already been merged.";
  } else if (refusal) {
    // Two scheduled appointments: kept from above.
  } else if (aZoho && bZoho) {
    refusal = `Cannot merge because both customers are linked to Zoho contacts (${aZoho} and ${bZoho}).`;
  } else {
    // Rule A-Z: every invoice-ledger contact and quotation contact across
    // both customers' jobs must equal the survivor's Zoho contact (or be
    // empty), because customer_zoho_links never moves.
    const referenced = await financialContacts(trx, ids);
    const invalid = referenced.filter((contact) => contact !== survivorZoho);
    if (invalid.length > 0) {
      const survivorLink = survivorZoho
        ? `is linked to Zoho contact ${survivorZoho}`
        : "has no Zoho contact";
      refusal = `Cannot merge: ${survivor.name} ${survivorLink}, but quotes or orders reference Zoho contact ${invalid.join(", ")}. Every quote and order must use the surviving customer's Zoho contact.`;
    }
  }

  const base = {
    aId,
    bId,
    survivorId: survivor.id,
    loserId: loser.id,
    survivorName: survivor.name,
    loserName: loser.name,
    survivorMobile: survivor.mobile,
    loserMobile: loser.mobile,
    survivorZohoContactId: survivorZoho,
    loserZohoContactId: loserZoho,
    survivorJobCount: countJobs(survivor.id),
    loserJobCount: countJobs(loser.id),
    survivorHasOpenLead: hasOpenLead(survivor.id),
    loserHasOpenLead: hasOpenLead(loser.id),
    leadIds: loserLeads.map((lead) => lead.id),
    leadRefs: loserLeads.map((lead) => lead.lead_ref),
    orderIds: loserOrders.map((order) => order.id),
    orderDisplayIds: loserOrders.map((order) => order.display_id),
    appointmentIds: loserAppointments.map((appointment) => appointment.id),
    appointmentCount: loserAppointments.length,
    enquiries,
    defaultSurvivorLeadId,
    refusal,
  };
  return { ...base, fingerprint: makeFingerprint(base) };
}

/**
 * Repair step 3's survivor rule: the open lead; both open → the latest
 * contact (then the surviving customer's lead); none open → the latest
 * created.
 */
export function defaultSurvivingEnquiry(
  liveLeads: ReadonlyArray<{ id: string; customer_id: string; lead_status: string; created_at: Date; last_contact_at: Date | null }>,
  survivorCustomerId: string,
): string | null {
  if (liveLeads.length === 0) return null;
  if (liveLeads.length === 1) return liveLeads[0].id;
  const open = liveLeads.filter((lead) => lead.lead_status === "Active" || lead.lead_status === "Unresponsive");
  if (open.length === 1) return open[0].id;
  const time = (value: Date | null) => value ? new Date(value).getTime() : 0;
  const pool = open.length ? open : liveLeads;
  const sorted = [...pool].sort((x, y) => open.length
    ? time(y.last_contact_at) - time(x.last_contact_at)
      || Number(y.customer_id === survivorCustomerId) - Number(x.customer_id === survivorCustomerId)
    : time(y.created_at) - time(x.created_at));
  return sorted[0].id;
}

/**
 * The narrower consultant Link rule. Admins use the A-Z-checked plan itself.
 * Phase 18 §A: refused when both leads are open or both have a scheduled
 * appointment ("Ask an admin to merge"), and when both customers have jobs.
 */
export function linkAllowed(plan: MergePlan): boolean {
  if (plan.refusal) return false;
  if (plan.survivorJobCount > 0 && plan.loserJobCount > 0) return false;
  if (plan.enquiries.length === 2) {
    if (plan.enquiries.every((enquiry) => enquiry.open)) return false;
    if (plan.enquiries.every((enquiry) => enquiry.hasScheduledAppointment)) return false;
  }
  return !(plan.survivorHasOpenLead && plan.loserHasOpenLead);
}

/** Restore constraint and actor state after merge before the caller's own write. */
export async function resetCustomerRepairContext(trx: Trx): Promise<void> {
  await sql`select set_config('app.customer_repair_actor', '', true)`.execute(trx);
  await sql`set constraints public.orders_lead_customer_id_fkey immediate`.execute(trx);
}

async function lockById(
  trx: Trx,
  table: "orders" | "appointments" | "leads",
  ids: string[],
): Promise<void> {
  for (const id of [...ids].sort()) {
    if (table === "orders") {
      await trx.selectFrom("orders").select("id").where("id", "=", id).forUpdate().executeTakeFirst();
    } else if (table === "appointments") {
      await trx.selectFrom("appointments").select("id").where("id", "=", id).forUpdate().executeTakeFirst();
    } else {
      await trx.selectFrom("leads").select("id").where("id", "=", id).forUpdate().executeTakeFirst();
    }
  }
}

/**
 * Execute a previously previewed merge. Child rows are locked before customer
 * rows in the same order as the rest of the app, then the plan is rebuilt under
 * those locks; any drift refuses the merge before a write.
 */
export async function executeMerge(
  trx: Trx,
  preview: MergePlan,
  actorId: string,
  source: "admin" | "link" | "repair",
  options: { survivorLeadId?: string | null } = {},
): Promise<ExecuteMergeResult> {
  if (preview.refusal) throw new UserFacingError(preview.refusal);
  await sql`set constraints public.orders_lead_customer_id_fkey deferred`.execute(trx);
  await sql`select set_config('app.customer_repair_actor', ${actorId}, true)`.execute(trx);

  const ids = [preview.aId, preview.bId].sort();
  // Identity advisory locks first (the global order: advisory keys → orders →
  // appointments → leads → customers). Keys are read unlocked here; the
  // fingerprint re-check below plus the second lock call after the customer
  // row locks cover a key that changed in between.
  const keyRows = await trx
    .selectFrom("customers")
    .select(["mobile_key", "telegram_chat_id"])
    .where("id", "in", ids)
    .execute();
  await lockIdentityKeys(trx, {
    mobileKeys: keyRows.map((row) => row.mobile_key),
    telegramChatIds: keyRows.map((row) => row.telegram_chat_id),
  });
  const [initialLeads, initialOrders, initialAppointments] = await Promise.all([
    trx.selectFrom("leads").select("id").where("customer_id", "in", ids).execute(),
    trx.selectFrom("orders").select("id").where("customer_id", "in", ids).execute(),
    trx.selectFrom("appointments").select("id").where("customer_id", "in", ids).execute(),
  ]);
  await lockById(trx, "orders", initialOrders.map((row) => row.id));
  await lockById(trx, "appointments", initialAppointments.map((row) => row.id));
  await lockById(trx, "leads", initialLeads.map((row) => row.id));

  const lockedCustomers: LockedCustomer[] = [];
  const lockedKeys = new Set([
    ...keyRows.map((row) => `m:${row.mobile_key}`),
    ...keyRows.map((row) => `t:${row.telegram_chat_id}`),
  ]);
  for (const id of ids) {
    const customer = await trx
      .selectFrom("customers")
      .select(["id", "name", "mobile", "mobile_key", "telegram_chat_id", "email", "merged_into_id", "created_at", "identity_suppressed"])
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!customer) throw new UserFacingError("One of these customers is no longer available.");
    // A key that changed between the unlocked read and the row lock is not
    // advisory-locked; taking that lock now (under the row lock) could
    // deadlock, so the merge is refused and retried instead.
    if (!lockedKeys.has(`m:${customer.mobile_key}`) || !lockedKeys.has(`t:${customer.telegram_chat_id}`)) {
      throw new UserFacingError("This customer changed since the merge preview. Preview it again before merging.");
    }
    lockedCustomers.push(customer as LockedCustomer);
  }

  const current = await planMerge(trx, preview.aId, preview.bId);
  if (current.fingerprint !== preview.fingerprint) {
    throw new UserFacingError("This customer changed since the merge preview. Preview it again before merging.");
  }
  if (current.refusal) throw new UserFacingError(current.refusal);

  const survivor = lockedCustomers.find((customer) => customer.id === current.survivorId)!;
  const loser = lockedCustomers.find((customer) => customer.id === current.loserId)!;

  const movedLeadIds = current.leadIds;
  const movedOrderIds = current.orderIds;
  const movedAppointmentIds = current.appointmentIds;

  if (movedOrderIds.length > 0) {
    await trx.updateTable("orders").set({ customer_id: survivor.id }).where("id", "in", movedOrderIds).execute();
  }
  if (movedAppointmentIds.length > 0) {
    await trx.updateTable("appointments").set({ customer_id: survivor.id }).where("id", "in", movedAppointmentIds).execute();
  }

  // Phase 18 §A / G: two live leads become enquiries of one lead, under the
  // repair actor and deferred FK set above (lead-merge.ts, as repair step 3).
  // The other enquiry's live quotes carry into the survivor's current one.
  // This runs before the leads move: the merged-away lead is archived first,
  // so the one-live-lead-per-customer index never sees two live leads.
  let survivorLeadId: string | null = current.defaultSurvivorLeadId;
  let leadMerge: JsonObject | null = null;
  if (current.enquiries.length === 2) {
    // Spec 21b: exactly one open enquiry → it survives, whatever was picked.
    const locked = lockedSurvivorLeadId(current.enquiries);
    if (locked && options.survivorLeadId && options.survivorLeadId !== locked) throw new UserFacingError(MERGE_SURVIVOR_LOCKED_MESSAGE);
    const chosen = locked ?? options.survivorLeadId ?? current.defaultSurvivorLeadId;
    if (!chosen || !current.enquiries.some((enquiry) => enquiry.leadId === chosen)) {
      throw new UserFacingError("Choose which enquiry survives the merge.");
    }
    const other = current.enquiries.find((enquiry) => enquiry.leadId !== chosen)!;
    const result = await mergeLeadsIntoCycles(trx, {
      survivorId: chosen,
      loserIds: [other.leadId],
      actorId,
      source: "user",
      mergingCustomerIds: [survivor.id, loser.id],
    });
    survivorLeadId = result.survivorId;
    leadMerge = { survivor_lead_id: result.survivorId, merged_lead_ids: result.loserIds, survivor_cycle: result.survivorCycle };
  }
  if (movedLeadIds.length > 0) {
    await trx.updateTable("leads").set({ customer_id: survivor.id, updated_at: new Date() }).where("id", "in", movedLeadIds).execute();
  }

  // Mark the loser merged before copying identity keys: once the enforce
  // partial unique indexes exist, the loser no longer participates in them.
  await trx.updateTable("customers").set({
    merged_into_id: survivor.id,
    merged_at: new Date(),
    merged_by: actorId,
  }).where("id", "=", loser.id).execute();

  // Another live identity (not merged, not suppressed, neither of the pair)
  // holding the key. Both customers' keys are advisory-locked above.
  const liveHolder = async (column: "mobile_key" | "telegram_chat_id", value: string | null) => value
    ? Boolean(await trx
        .selectFrom("customers")
        .select("id")
        .where(column, "=", value)
        .where("id", "!=", loser.id)
        .where("id", "!=", survivor.id)
        .where("merged_into_id", "is", null)
        .where("identity_suppressed", "=", false)
        .executeTakeFirst())
    : false;

  const copiedFields: string[] = [];
  const survivorPatch: UpdateObject<DB, "customers"> = {};
  if (!survivor.email && loser.email) {
    survivorPatch.email = loser.email;
    copiedFields.push("email");
  }
  if (!survivor.telegram_chat_id && loser.telegram_chat_id
    && !(await liveHolder("telegram_chat_id", loser.telegram_chat_id))) {
    survivorPatch.telegram_chat_id = loser.telegram_chat_id;
    copiedFields.push("telegram_chat_id");
  }
  // Fill, never overwrite: the survivor takes the loser's mobile only when it
  // has none, and mobile and mobile_key move together. When the survivor
  // already stores the same number without its key (a key once withheld
  // because the loser held it), it takes the loser's key, so the identity is
  // not lost when the loser stops being live.
  const loserKeyFree = loser.mobile_key ? !(await liveHolder("mobile_key", loser.mobile_key)) : true;
  if (!survivor.mobile?.trim() && loser.mobile && loserKeyFree) {
    survivorPatch.mobile = loser.mobile;
    survivorPatch.mobile_key = loser.mobile_key;
    copiedFields.push("mobile");
  } else if (!survivor.mobile_key && loser.mobile_key && loserKeyFree
    && mobileKey(survivor.mobile) === loser.mobile_key) {
    survivorPatch.mobile_key = loser.mobile_key;
    copiedFields.push("mobile_key");
  }
  // A suppressed survivor was kept apart from a live holder of its key. When
  // no live holder of its final keys remains (typically the loser was that
  // holder), it becomes a normal identity again.
  if (survivor.identity_suppressed) {
    const finalMobileKey = (survivorPatch.mobile_key as string | null | undefined) ?? survivor.mobile_key;
    const finalTelegram = (survivorPatch.telegram_chat_id as string | null | undefined) ?? survivor.telegram_chat_id;
    if (!(await liveHolder("mobile_key", finalMobileKey)) && !(await liveHolder("telegram_chat_id", finalTelegram))) {
      survivorPatch.identity_suppressed = false;
      survivorPatch.identity_note = null;
      copiedFields.push("identity_unsuppressed");
    }
  }
  if (Object.keys(survivorPatch).length > 0) {
    try {
      await trx.updateTable("customers").set(survivorPatch).where("id", "=", survivor.id).execute();
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        throw new UserFacingError("Another customer already uses this mobile or Telegram chat.");
      }
      throw error;
    }
  }

  const moved: JsonObject = {
    lead_ids: movedLeadIds,
    lead_refs: current.leadRefs,
    order_ids: movedOrderIds,
    order_display_ids: current.orderDisplayIds,
    appointment_ids: movedAppointmentIds,
    copied_to_survivor: copiedFields,
    survivor_zoho_contact_id: current.survivorZohoContactId,
    merged_zoho_contact_id: current.loserZohoContactId,
    ...(leadMerge ? { lead_merge: leadMerge } : {}),
  };
  await trx.insertInto("customer_merges").values({
    survivor_id: survivor.id,
    merged_id: loser.id,
    actor_id: actorId,
    source,
    moved,
  }).execute();

  const scheduled = movedAppointmentIds.length > 0
    ? await trx.selectFrom("appointments").select("id")
        .where("id", "in", movedAppointmentIds).where("status", "=", "scheduled").execute()
    : [];

  return {
    survivorId: survivor.id,
    loserId: loser.id,
    survivorLeadId,
    scheduledAppointmentIds: scheduled.map((row) => row.id),
    moved: {
      leadIds: movedLeadIds,
      orderIds: movedOrderIds,
      appointmentIds: movedAppointmentIds,
    },
  };
}
