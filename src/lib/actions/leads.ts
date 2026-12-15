"use server";
import "server-only";
import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { sql, type Transaction } from "kysely";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import type { DB } from "@/lib/db/schema";
import { deriveRecommendations, deriveBuyingReadiness, deriveDaysToMoveIn, deriveActionRequired, deriveDueStatus } from "@/lib/leads/funnel-engine";
import { leadFollowUpLabel } from "@/lib/leads/follow-up";
import { addDays, todayInSingapore, toSgDate, type SgDate } from "@/lib/leads/sg-date";
import { syncAppointment, unsyncAppointment } from "@/lib/calendar/sync";
import { executeConfirmedCustomerLink } from "@/lib/customers/confirm-link";
import { describeCollision, type CustomerCollisionInfo } from "@/lib/customers/collision";
import { findOrCreateCustomer, identityWriteError, lockLiveCustomer, mobileEditCollision, setCustomerContact, type IdentityCollision } from "@/lib/customers/identity";
import { abortWith, runAtomic, runAtomicAction } from "@/lib/customers/atomic";
import { queueZohoSalutationSync, syncZohoSalutation } from "@/lib/zoho/salutation-sync";
import { isCalendarConfigured } from "@/lib/calendar/google";
import { archiveLeadSchema, leadCreateSchema, leadDetailsSchema, leadQuickEditSchema, logUpdateSchema, markAsWonSchema, recommendationSchema, reopenContextSchema, reopenLeadSchema } from "@/lib/validation/lead";
import { declinedOldQuotes, liveOldQuotes, planReopen, reopenRefusal, REOPEN_CHOICE_STALE_MESSAGE, REOPEN_STALE_MESSAGE, REOPEN_UNAVAILABLE_MESSAGE, type ReopenJob } from "@/lib/leads/reopen";
import { priorEnquiryFacts } from "@/lib/customers/lead-merge";
import { declineLedgerRefusal, declineRoleRefusal } from "@/lib/orders/decline";
import { writeQuoteDecline, writeQuoteUndecline } from "@/lib/orders/decline-write";
import { loadInvoiceLedger } from "@/lib/invoices/service";
import { engineQuoteInputs, leadCurrentQuotes, leadValueCents, loadQuoteValidDaysDefault, type CurrentQuote } from "@/lib/leads/current-quotes";
import { withLeadValue } from "@/lib/leads/priority";
import { UNDISMISSABLE_RECOMMENDATIONS } from "@/lib/leads/funnel-types";
import { actionErrorMessage } from "@/lib/user-facing-error";
import { ASK_ADMIN_FOR_DEPOSIT, bandRefusalFor, DELETE_LEAD_HAS_JOBS, DELETE_LEAD_HAS_MERGED, DELETE_LEAD_MERGED_AWAY, followedJobFor, guardErrorMessage, jobBand, liveJobs, loadCurrentCycleJobs, type FollowedJob } from "@/lib/leads/job-band";
import { UserFacingError } from "@/lib/user-facing-error";
import { loadPastCustomers } from "@/lib/customers/past-customer";
import { mobileKey } from "@/lib/customers/identity-key";

const nextLeadRef = () => `MN-${Date.now()}-${randomBytes(3).toString("hex")}`;
type IdentityCollisionResult = CustomerCollisionInfo;
/** Live quotes a customer-declined Accept should open Decline quote for. */
export type DeclineCandidate = { id: string; displayId: string };
type ActionResult =
  | { ok: true; savedAs?: string }
  | { ok: false; error: string; conflict?: { leadId: string; leadRef: string }; collision?: IdentityCollisionResult; job?: FollowedJob; declineQuotes?: DeclineCandidate[]; reopen?: ReopenOffer };
/** Lead create on a closed lead offers Reopen on that lead (Phase 18 PM S8). */
export type ReopenOffer = { leadId: string; leadRef: string; leadName: string };
type StageRefusal = { ok: false; error: string; job: FollowedJob };

/**
 * Phase 18 §D pre-check: while the current enquiry has a live job, a manual
 * stage change must stay inside the job's band. Runs under the caller's lead
 * row lock, before any write, so the readable copy works with or without the
 * database guard; the guard's own error maps to the same copy.
 */
async function stageRefusal(trx: Transaction<DB>, leadId: string, from: string, to: string | undefined): Promise<StageRefusal | null> {
  if (to === undefined || from === to) return null;
  const band = jobBand(await loadCurrentCycleJobs(trx, leadId));
  if (band.kind === "none") return null;
  const error = bandRefusalFor(band, to);
  if (!error) return null;
  return { ok: false, error, job: followedJobFor(band)! };
}

/** Maps the database guard's refusal to the same readable result. */
async function withStageGuard<T>(target: string | undefined, run: () => Promise<T>): Promise<T | { ok: false; error: string }> {
  try {
    return await run();
  } catch (error) {
    const message = guardErrorMessage(error, target ?? "");
    if (message) return { ok: false, error: message };
    throw error;
  }
}
const revalidateLead = (id: string) => {
  revalidatePath("/queue"); revalidatePath("/leads");
  revalidatePath(`/leads/${id}`); revalidatePath(`/leads/${id}/edit`);
};

/** Phase 18D: the lead carries no identity of its own; its customer does. */
type LeadForIdentity = {
  id: string;
  customer_id: string;
};

type LeadIdentityResolution =
  | { ok: true; customerId: string; zohoCustomerId: string | null; appointmentIds: string[] }
  | { ok: false; error: string; collision?: IdentityCollisionResult };

/**
 * Customer side of a lead edit. The caller has already locked the lead row and
 * checked its expected_updated_at token, so a confirmed Link (merge) can run
 * here before the lead itself is written, all in one transaction.
 */
async function resolveLeadCustomerForEdit(
  trx: Transaction<DB>,
  args: {
    lead: LeadForIdentity;
    name?: string;
    mobile?: string;
    linkCustomerId?: string;
    actorId: string;
    actorRole: "consultant" | "admin";
  },
): Promise<LeadIdentityResolution> {
  const collisionFailure = (collision: IdentityCollision) =>
    describeCollision(trx, args.lead.customer_id, collision, args.actorRole);

  let customerId = args.lead.customer_id;
  // The form showed the customer's name and mobile, so those are the base an
  // unchanged field is compared against. Read once, before any Link, so a
  // confirmed Link never renames the survivor with an untouched name field.
  // A plain read: setCustomerContact takes the customer locks in its own order.
  const shown = await trx.selectFrom("customers").select(["name", "mobile"])
    .where("id", "=", customerId).executeTakeFirstOrThrow();
  const appointmentIds: string[] = [];
  const collision = await mobileEditCollision(trx, customerId, args.mobile, shown.mobile);
  if (collision) {
    if (!args.linkCustomerId) return collisionFailure(collision);
    if (args.linkCustomerId !== collision.customerId) {
      return { ok: false, error: "This customer match changed. Reload and try again." };
    }
    const linked = await executeConfirmedCustomerLink(trx, {
      currentCustomerId: customerId,
      targetCustomerId: args.linkCustomerId,
      actorId: args.actorId,
      actorRole: args.actorRole,
    });
    if (!linked.ok) return { ok: false, error: linked.error };
    customerId = linked.survivorId;
    appointmentIds.push(...linked.appointmentIds);
  } else if (args.linkCustomerId) {
    return { ok: false, error: "This customer match changed. Reload and try again." };
  }

  const contact = await setCustomerContact(trx, customerId, {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.mobile !== undefined ? { mobile: args.mobile } : {}),
  }, {
    base: {
      ...(args.name !== undefined ? { name: shown.name } : {}),
      ...(args.mobile !== undefined ? { mobile: shown.mobile } : {}),
    },
  });
  if (contact.collision) return collisionFailure(contact.collision);

  let zohoCustomerId: string | null = null;
  if (contact.nameOrSalutationChanged) {
    const customer = await trx.selectFrom("customers").select("salutation").where("id", "=", customerId).executeTakeFirst();
    await queueZohoSalutationSync(trx, customerId, customer?.salutation ?? null);
    zohoCustomerId = customerId;
  }
  return { ok: true, customerId, zohoCustomerId, appointmentIds };
}

export async function getLeadModalData(id: string) {
  await requireRole(["consultant", "admin"]);
  archiveLeadSchema.parse({ lead_id: id });
  // Phase 18D: the customer is the lead's identity, so the modal's name,
  // mobile and Telegram chat are the customer's, not the retiring leads copies.
  const { customer_name, customer_mobile, customer_telegram_chat_id, ...leadFields } = await db.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .selectAll("leads")
    .select([
      "customers.name as customer_name",
      "customers.mobile as customer_mobile",
      "customers.telegram_chat_id as customer_telegram_chat_id",
      sql<string | null>`leads.next_action_date::text`.as("next_action_date_text"),
      sql<string | null>`leads.move_in_date::text`.as("move_in_date_text"),
    ])
    .where("leads.id", "=", id)
    .executeTakeFirstOrThrow();
  const lead = { ...leadFields, name: customer_name, mobile: customer_mobile, telegram_chat_id: customer_telegram_chat_id };
  const [interactions, profiles, appointment, lastCompletedAppointment, customer, pastCustomers] = await Promise.all([
    db.selectFrom("lead_interactions").leftJoin("profiles", "profiles.id", "lead_interactions.created_by")
      .select(["lead_interactions.id", "occurred_at", "interaction_type", "direction", "channel", "note", "profiles.full_name"])
      .where("lead_id", "=", id).orderBy("occurred_at", "desc").orderBy("lead_interactions.id", "desc").execute(),
    db.selectFrom("profiles").select(["id", "full_name", "is_active", "role"]).execute(),
    db.selectFrom("appointments")
      .leftJoin("orders", join => join
        .onRef("orders.lead_id", "=", "appointments.lead_id")
        .on("orders.is_draft", "=", true))
      .leftJoin("appointment_estimates as estimate", join => join
        .onRef("estimate.appointment_id", "=", "appointments.id")
        .on("estimate.archived_at", "is", null))
      .leftJoin("profiles as estimate_updater", "estimate_updater.id", "estimate.updated_by")
      .selectAll("appointments")
      .select([
        "orders.id as draft_order_id",
        "estimate.final_price_cents as estimate_final_price_cents",
        "estimate.updated_at as estimate_updated_at",
        "estimate_updater.full_name as estimate_updated_by_name",
      ])
      .where("appointments.lead_id", "=", id)
      .orderBy("appointments.created_at", "desc")
      .executeTakeFirst(),
    // Separate lookup: the label counts days from the latest ATTENDED
    // consultation, whatever the newest appointment's status is.
    db.selectFrom("appointments")
      .select(sql<Date | null>`max(scheduled_at)`.as("last_at"))
      .where("lead_id", "=", id)
      .where("status", "=", "completed")
      .executeTakeFirst(),
    // The lead's customer (booking picker preselect, customer page link) and
    // the Past customer badge, shown as on the lead page.
    lead.customer_id
      ? db.selectFrom("customers").select(["id", "name", "mobile", "telegram_chat_id"])
          .where("id", "=", lead.customer_id).where("merged_into_id", "is", null).executeTakeFirst()
      : Promise.resolve(undefined),
    loadPastCustomers(db, [id]),
  ]);
  // Phase 18 §D: the job the lead's stage follows ("Follows quote DW-…").
  const followedJob = followedJobFor(jobBand(await loadCurrentCycleJobs(db, id)));
  // Phase 18 §E: the current enquiry's quotes; priority uses their value.
  const currentQuotes = await leadCurrentQuotes(db, id);
  const date = (value: Date | string | null) => value ? toSgDate(new Date(value)) : null;
  const actionRequired = deriveActionRequired({ ...lead, next_action_date: lead.next_action_date_text }, todayInSingapore());
  const appointmentWithEstimate = appointment ? (() => {
    const {
      estimate_final_price_cents,
      estimate_updated_at,
      estimate_updated_by_name,
      ...appointmentRow
    } = appointment;
    return {
      ...appointmentRow,
      estimate: estimate_final_price_cents != null ? {
        finalPriceCents: estimate_final_price_cents,
        updatedAt: estimate_updated_at!,
        updatedByName: estimate_updated_by_name ?? "Unknown",
      } : null,
    };
  })() : null;
  return { lead: { ...withLeadValue(lead, leadValueCents(currentQuotes, lead.estimated_value_cents), currentQuotes.some(quote => quote.status === "sent")),
    created_date_text: date(lead.created_at), initiated_date_text: date(lead.first_initiated_at),
    last_contact_date_text: date(lead.last_contact_at), last_response_date_text: date(lead.last_customer_response_at),
    buying_readiness: deriveBuyingReadiness(lead.funnel_stage),
    days_to_move_in: deriveDaysToMoveIn(lead.move_in_date_text, todayInSingapore()),
    action_required: actionRequired, due_status: deriveDueStatus(actionRequired, lead.next_action_date_text, todayInSingapore()),
    follow_up_label: leadFollowUpLabel({ funnelStage: lead.funnel_stage, isArchived: lead.is_archived, lastCompletedAt: lastCompletedAppointment?.last_at ?? null, today: todayInSingapore() }),
  }, interactions, appointment: appointmentWithEstimate, calendarConfigured: isCalendarConfigured(),
    customer: customer ?? null, pastCustomer: pastCustomers.has(id), ownerName: profiles.find(person => person.id === (lead.assigned_consultant_id ?? lead.owner_id))?.full_name ?? "Unassigned",
    consultants: profiles.filter(person => person.is_active && (person.role === "admin" || person.role === "consultant")),
    followedJob, currentQuotes,
  };
}

export async function createLead(input: unknown): Promise<{ ok: true; id: string; savedAs?: string } | { ok: false; error: string; conflict?: { leadId: string; leadRef: string }; reopen?: ReopenOffer }> {
  const session = await requireRole(["consultant", "admin"]);
  // A bad field (e.g. a non-numeric Telegram chat ID) is a readable refusal,
  // not a thrown validation error that production would redact.
  const validated = leadCreateSchema.safeParse(input);
  if (!validated.success) {
    return { ok: false, error: validated.error.issues[0]?.message ?? "Check the lead details and try again." };
  }
  const p = validated.data;
  const outcome = await runAtomicAction(() => db.transaction().execute(async (trx) => {
    const identity = await findOrCreateCustomer(trx, {
      name: p.name,
      mobile: p.mobile,
      telegramChatId: p.telegram_chat_id,
      createdBy: session.user.id,
    });
    // An open lead is the one to name: it wins over a newer closed lead.
    const existingLead = await trx.selectFrom("leads")
      .select(["id", "lead_ref", "lead_status"])
      .where("customer_id", "=", identity.customerId)
      .where(liveLeadSql())
      .orderBy(sql`case when lead_status in ('Active', 'Unresponsive') then 0 else 1 end`)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (existingLead && (existingLead.lead_status === "Active" || existingLead.lead_status === "Unresponsive")) {
      return abortWith({ ok: false as const, error: `${identity.savedName} already has an open lead ${existingLead.lead_ref}`, conflict: { leadId: existingLead.id, leadRef: existingLead.lead_ref } });
    }
    if (existingLead) {
      // Phase 18 (PM S8): a closed lead is reopened, never duplicated. The
      // form opens the Reopen dialog on that lead; cancelling creates nothing.
      return abortWith({ ok: false as const, error: `${identity.savedName} already has lead ${existingLead.lead_ref}. Reopen it to start a new enquiry.`, conflict: { leadId: existingLead.id, leadRef: existingLead.lead_ref }, reopen: { leadId: existingLead.id, leadRef: existingLead.lead_ref, leadName: identity.savedName } });
    }
    const row = await trx.insertInto("leads").values({
      renovation_buying_stage: p.renovation_buying_stage ?? null, engagement_quality: p.engagement_quality ?? null,
      estimated_value_cents: p.estimated_value_sgd == null ? null : Math.round(p.estimated_value_sgd * 100),
      // Phase 18D: name, mobile and Telegram chat live on the customer only.
      lead_ref: nextLeadRef(),
      customer_id: identity.customerId,
      first_initiated_at: new Date(`${p.first_initiated_date}T00:00:00+08:00`),
      // Required by the schema; the before-insert trigger immediately derives
      // the authoritative value from the funnel fields.
      lead_status: "Active",
      development: p.development ?? null, contact_channel: p.contact_channel,
      source: p.source ?? null, inbound_outbound: p.inbound_outbound ?? null,
      primary_product: p.primary_product ?? null, funnel_stage: p.funnel_stage,
      // A blank/omitted next action defaults to the day after initiation —
      // never the server's today, which drifts a day behind every midnight SGT.
      next_action_date: p.next_action_date ?? addDays(p.first_initiated_date, 1),
      closure_reason: p.closure_reason ?? null,
      interaction_summary: p.interaction_summary ?? null, owner_id: session.user.id,
    }).returning("id").executeTakeFirstOrThrow();
    // A lead created already Won still needs an attributed stage event so
    // conversion analytics sees the same history as a later transition.
    if (p.funnel_stage === "Won") {
      await trx.insertInto("lead_stage_events").values({
        lead_id: row.id, from_stage: null, to_stage: "Won",
        changed_at: new Date(), changed_by: session.user.id, source: "user",
      }).execute();
    }
    return { ok: true as const, id: row.id, savedAs: identity.matchedBy ? identity.savedName : undefined };
  }));
  if (outcome.ok) revalidateLead(outcome.id);
  return outcome;
}

export async function logLeadUpdate(input: unknown): Promise<ActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  const p = logUpdateSchema.parse(input);
  const outcome: ActionResult = await withStageGuard(p.funnel_stage, () => runAtomic(() => db.transaction().execute(async (trx): Promise<ActionResult> => {
    const before = await trx.selectFrom("leads")
      .select(["funnel_stage", "last_outcome"])
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirstOrThrow();
    const refused = await stageRefusal(trx, p.lead_id, before.funnel_stage, p.funnel_stage);
    if (refused) return abortWith(refused);
    // Phase 18 §E: quotes live in order_quotations only; a log update never
    // writes the old lead quote fields.
    const recommendationChanged = before.funnel_stage !== p.funnel_stage ||
      before.last_outcome !== p.last_outcome;
    const updated = await trx.updateTable("leads").set({
      funnel_stage: p.funnel_stage, last_outcome: p.last_outcome,
      next_action_date: p.next_action_date ?? null,
      action_detail: p.action_detail ?? null,
      interaction_summary: p.interaction_summary ?? null,
      ...(p.funnel_stage === "Lost" || p.funnel_stage === "Not Qualified"
        ? { closure_reason: p.closure_reason! } : {}),
      ...(recommendationChanged ? { dismissed_recommendations: sql`'{}'::text[]` } : {}),
      updated_at: new Date(),
    }).where("id", "=", p.lead_id)
      .where(sql<boolean>`date_trunc('milliseconds', updated_at) = ${p.expected_updated_at}`)
      .returning("id").executeTakeFirst();
    if (!updated) throw new Error("This lead changed since you opened it. Reload the page before saving.");
    const interaction = p.last_outcome === "Customer Replied"
      ? { direction: "Inbound" as const, interaction_type: "Customer Message" as const }
      : p.last_outcome === "No Response"
        ? { direction: "Outbound" as const, interaction_type: "Follow-Up" as const }
        : p.last_outcome === "Awaiting Customer"
          ? { direction: "Outbound" as const, interaction_type: "Reply" as const }
          : { direction: p.direction, interaction_type: p.interaction_type };
    await trx.insertInto("lead_interactions").values({
      lead_id: p.lead_id, occurred_at: new Date(), ...interaction,
      note: p.note ?? null, created_by: session.user.id,
    }).execute();
    if (before.funnel_stage !== p.funnel_stage) {
      await trx.insertInto("lead_stage_events").values({
        lead_id: p.lead_id, from_stage: before.funnel_stage,
        to_stage: p.funnel_stage, changed_at: new Date(),
        changed_by: session.user.id, source: "user",
      }).execute();
    }
    return { ok: true };
  })));
  if (outcome.ok) revalidateLead(p.lead_id);
  return outcome;
}

export async function editLeadDetails(input: unknown): Promise<ActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  const p = leadDetailsSchema.parse(input);
  // Phase 18D: name and mobile belong to the customer; the lead row never
  // receives them.
  const { id, expected_updated_at, owner_id, estimated_value_sgd, link_customer_id, name, mobile, ...fields } = p;
  let zohoCustomerId: string | null = null;
  let appointmentIds: string[] = [];
  const outcome: ActionResult = await withStageGuard(fields.funnel_stage, () => runAtomicAction(() => db.transaction().execute(async (trx): Promise<ActionResult> => {
    const before = await trx.selectFrom("leads").select(["id", "updated_at", "move_in_date", "funnel_stage", "customer_id"])
      .where("id", "=", id).forUpdate().executeTakeFirstOrThrow();
    if (Math.floor(before.updated_at.getTime()) !== Math.floor(expected_updated_at.getTime())) {
      return { ok: false, error: "This lead changed since you opened it. Reload and try again." };
    }
    const refused = await stageRefusal(trx, id, before.funnel_stage, fields.funnel_stage);
    if (refused) return refused;
    const identity = await resolveLeadCustomerForEdit(trx, {
      lead: before,
      name,
      mobile,
      linkCustomerId: link_customer_id,
      actorId: session.user.id,
      actorRole: session.profile.role === "admin" ? "admin" : "consultant",
    });
    if (!identity.ok) return abortWith(identity);
    zohoCustomerId = identity.zohoCustomerId;
    appointmentIds = identity.appointmentIds;

    const oldMoveIn = before.move_in_date ? String(before.move_in_date).slice(0, 10) : null;
    const moveInChanged = fields.move_in_date !== undefined && fields.move_in_date !== oldMoveIn;
    // Always written, even for a contact-only edit: the updated_at bump is
    // what refuses another form still holding the old expected_updated_at.
    const row = await trx.updateTable("leads").set({
      ...fields, owner_id, assigned_consultant_id: owner_id,
      ...(identity.customerId !== before.customer_id ? { customer_id: identity.customerId } : {}),
      ...(estimated_value_sgd !== undefined ? { estimated_value_cents: estimated_value_sgd === null ? null : Math.round(estimated_value_sgd * 100) } : {}),
      ...(moveInChanged ? { dismissed_recommendations: sql`'{}'::text[]` } : {}),
      updated_at: new Date(),
    }).where("id", "=", id)
      .returning("id").executeTakeFirst();
    if (!row) return abortWith({ ok: false as const, error: "This lead changed since you opened it. Reload and try again." });
    // The details form has no stage control, but a funnel_stage change that
    // reaches this action still gets the same attributed history as the
    // editors that expose one.
    if (fields.funnel_stage !== undefined && before.funnel_stage !== fields.funnel_stage) {
      await trx.insertInto("lead_stage_events").values({
        lead_id: id, from_stage: before.funnel_stage, to_stage: fields.funnel_stage,
        changed_at: new Date(), changed_by: session.user.id, source: "user",
      }).execute();
    }
    return { ok: true };
  })));
  if (outcome.ok) {
    revalidateLead(id);
    if (zohoCustomerId) await syncZohoSalutation(zohoCustomerId);
    for (const appointmentId of [...new Set(appointmentIds)]) await syncAppointment(appointmentId);
  }
  return outcome;
}

export async function quickEditLead(input: unknown): Promise<ActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  const p = leadQuickEditSchema.parse(input);
  let zohoCustomerId: string | null = null;
  let appointmentIds: string[] = [];
  const outcome: ActionResult = await withStageGuard(p.funnel_stage, () => runAtomicAction(() => db.transaction().execute(async (trx): Promise<ActionResult> => {
    const before = await trx.selectFrom("leads").select([
      "id", "updated_at", "funnel_stage", "last_outcome", "customer_id",
      sql<string | null>`move_in_date::text`.as("move_in_date"),
    ]).where("id", "=", p.id).forUpdate().executeTakeFirst();
    if (!before) return { ok: false, error: "Lead not found." };
    if (Math.floor(before.updated_at.getTime()) !== Math.floor(p.expected_updated_at.getTime())) {
      return { ok: false, error: "This lead changed since you opened it. Reload the page before saving." };
    }
    const refused = await stageRefusal(trx, p.id, before.funnel_stage, p.funnel_stage);
    if (refused) return refused;
    const identity = await resolveLeadCustomerForEdit(trx, {
      lead: before,
      name: p.name,
      mobile: p.mobile,
      linkCustomerId: p.link_customer_id,
      actorId: session.user.id,
      actorRole: session.profile.role === "admin" ? "admin" : "consultant",
    });
    if (!identity.ok) return abortWith(identity);
    zohoCustomerId = identity.zohoCustomerId;
    appointmentIds = identity.appointmentIds;

    // Name and mobile went to the customer above. The lead row is still
    // written (updated_at included) so a contact-only edit refuses any other
    // form holding the old expected_updated_at.
    const row = await trx.updateTable("leads").set({
      ...(before.funnel_stage !== p.funnel_stage || before.move_in_date !== (p.move_in_date ?? null) || (p.last_outcome !== undefined && before.last_outcome !== p.last_outcome)
        ? { dismissed_recommendations: sql`'{}'::text[]` } : {}),
      owner_id: p.owner_id, assigned_consultant_id: p.owner_id,
      funnel_stage: p.funnel_stage,
      ...(identity.customerId !== before.customer_id ? { customer_id: identity.customerId } : {}),
      ...(p.renovation_buying_stage !== undefined ? { renovation_buying_stage: p.renovation_buying_stage } : {}),
      ...(p.engagement_quality !== undefined ? { engagement_quality: p.engagement_quality } : {}),
      ...(p.last_outcome !== undefined ? { last_outcome: p.last_outcome } : {}),
      ...(p.keys_collected !== undefined ? { keys_collected: p.keys_collected } : {}),
      ...(p.interaction_summary !== undefined ? { interaction_summary: p.interaction_summary } : {}),
      ...(p.historical_summary !== undefined ? { historical_summary: p.historical_summary } : {}),
      ...(p.funnel_stage === "Lost" || p.funnel_stage === "Not Qualified" ? { closure_reason: p.closure_reason } : {}),
      next_action_date: p.next_action_date ?? null, move_in_date: p.move_in_date ?? null,
      ...(p.estimated_value_sgd !== undefined ? { estimated_value_cents: p.estimated_value_sgd === null ? null : Math.round(p.estimated_value_sgd * 100) } : {}),
      action_detail: p.action_detail ?? null,
      development: p.development ?? null, contact_channel: p.contact_channel,
      source: p.source, primary_product: p.primary_product, updated_at: new Date(),
    }).where("id", "=", p.id)
      .returning("id").executeTakeFirst();
    if (!row) return abortWith({ ok: false as const, error: "This lead changed since you opened it. Reload the page before saving." });
    await trx.insertInto("lead_interactions").values({
      lead_id: p.id, occurred_at: new Date(), direction: null,
      interaction_type: "Note", note: "Lead details saved", created_by: session.user.id,
    }).execute();
    if (before.funnel_stage !== p.funnel_stage) {
      await trx.insertInto("lead_stage_events").values({
        lead_id: p.id, from_stage: before.funnel_stage, to_stage: p.funnel_stage,
        changed_at: new Date(), changed_by: session.user.id, source: "user",
      }).execute();
    }
    return { ok: true };
  })));
  if (outcome.ok) {
    revalidateLead(p.id);
    if (zohoCustomerId) await syncZohoSalutation(zohoCustomerId);
    for (const appointmentId of [...new Set(appointmentIds)]) await syncAppointment(appointmentId);
  }
  return outcome;
}


export async function acceptRecommendation(input: unknown): Promise<ActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  const p = recommendationSchema.parse(input);
  const outcome: ActionResult = await withStageGuard(undefined, () => runAtomic(() => db.transaction().execute(async (trx): Promise<ActionResult> => {
    const lead = await trx.selectFrom("leads").selectAll()
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirstOrThrow();
    const dates = await trx.selectFrom("leads").select([
      sql<string | null>`next_action_date::text`.as("next_action_date_text"),
      sql<string | null>`move_in_date::text`.as("move_in_date_text"),
    ]).where("id", "=", p.lead_id).executeTakeFirstOrThrow();
    const validDays = await loadQuoteValidDaysDefault(trx);
    const recommendations = deriveRecommendations({
      ...lead,
      next_action_date: dates.next_action_date_text as SgDate | null,
      move_in_date: dates.move_in_date_text as SgDate | null,
      ...engineQuoteInputs(await leadCurrentQuotes(trx, p.lead_id, validDays), validDays),
    }, todayInSingapore());
    const recommendation = recommendations.find((item) => item.code === p.code);
    if (!recommendation?.suggestedStage) return { ok: false, error: "This recommendation cannot be accepted." };
    // Phase 18 §D: while the current enquiry has a live job, a customer who
    // declined is recorded by declining the quote, and a customer who
    // confirmed becomes Won when an admin records the deposit.
    const jobs = await loadCurrentCycleJobs(trx, p.lead_id);
    const live = liveJobs(jobs);
    if (live.length && recommendation.suggestedStage !== lead.funnel_stage) {
      const liveQuotes = live.filter((job) => job.stage === "quote");
      if ((p.code === "customer-declined" || recommendation.suggestedStage === "Lost") && liveQuotes.length && liveQuotes.length === live.length) {
        return {
          ok: false,
          error: liveQuotes.length === 1
            ? `This lead follows quote ${liveQuotes[0].display_id}. Decline the quote to mark it lost.`
            : "This lead follows several quotes. Choose which quote the customer declined.",
          declineQuotes: liveQuotes.map((job) => ({ id: job.id, displayId: job.display_id })),
        };
      }
      if ((p.code === "customer-confirmed" || recommendation.suggestedStage === "Won") && liveQuotes.length) {
        return { ok: false, error: ASK_ADMIN_FOR_DEPOSIT };
      }
      const refused = await stageRefusal(trx, p.lead_id, lead.funnel_stage, recommendation.suggestedStage);
      if (refused) return refused;
    }
    if (recommendation.suggestedStage === "Lost" && !p.closure_reason) {
      return { ok: false, error: "Select a closure reason before marking this lead Lost." };
    }
    await trx.updateTable("leads").set({
      funnel_stage: recommendation.suggestedStage,
      ...(recommendation.suggestedStage === "Lost" ? { closure_reason: p.closure_reason } : {}),
      ...(recommendation.clearsOutcome ? { last_outcome: null } : {}),
      dismissed_recommendations: sql`'{}'::text[]`, updated_at: new Date(),
    }).where("id", "=", p.lead_id).execute();
    await trx.insertInto("lead_stage_events").values({
      lead_id: p.lead_id, from_stage: lead.funnel_stage,
      to_stage: recommendation.suggestedStage, changed_at: new Date(),
      changed_by: session.user.id, source: "user",
    }).execute();
    return { ok: true };
  })));
  if (outcome.ok) revalidateLead(p.lead_id);
  return outcome;
}

export async function dismissRecommendation(input: unknown): Promise<ActionResult> {
  await requireRole(["consultant", "admin"]);
  const p = recommendationSchema.parse(input);
  // Phase 18 D5: an expired quote is extended or declined, never dismissed.
  if (UNDISMISSABLE_RECOMMENDATIONS.includes(p.code)) return { ok: false, error: "Extend the quote or mark it declined." };
  await db.updateTable("leads").set({
    dismissed_recommendations: sql`array_append(dismissed_recommendations, ${p.code})`,
    updated_at: new Date(),
  }).where("id", "=", p.lead_id).execute();
  revalidateLead(p.lead_id);
  return { ok: true };
}

export async function archiveLead(input: unknown): Promise<void> {
  await requireRole(["consultant", "admin"]);
  const p = archiveLeadSchema.parse(typeof input === "string" ? { lead_id: input } : input);
  await db.transaction().execute(async trx => {
    const lead = await trx.selectFrom("leads").select(["id", "is_archived"])
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirst();
    if (!lead || lead.is_archived) {
      throw new Error("This lead is already archived or no longer exists.");
    }
    const scheduled = await trx.selectFrom("appointments").select("id")
      .where("lead_id", "=", p.lead_id).where("status", "=", "scheduled")
      .executeTakeFirst();
    if (scheduled) throw new Error("Complete or cancel the scheduled appointment before archiving this lead.");
    const archived = await trx.updateTable("leads").set({ is_archived: true, updated_at: new Date() })
      .where("id", "=", p.lead_id).where("is_archived", "=", false)
      .returning("id").executeTakeFirst();
    if (!archived) throw new Error("This lead is already archived or no longer exists.");
  });
  revalidateLead(p.lead_id);
}

export type DeleteLeadResult = { ok: true } | { ok: false; error: string };


async function deleteLeadBlocker(trx: Transaction<DB>, leadId: string): Promise<string | null> {
  const self = await trx.selectFrom("leads").select("merged_into_lead_id").where("id", "=", leadId).executeTakeFirst();
  if (self?.merged_into_lead_id) return DELETE_LEAD_MERGED_AWAY;
  const job = await trx.selectFrom("orders").select("id").where("lead_id", "=", leadId).limit(1).executeTakeFirst();
  if (job) return DELETE_LEAD_HAS_JOBS;
  const merged = await trx.selectFrom("leads").select("id").where("merged_into_lead_id", "=", leadId).limit(1).executeTakeFirst();
  if (merged) return DELETE_LEAD_HAS_MERGED;
  return null;
}

// Refusals are returned, not thrown: production Next.js redacts thrown
// Server Action errors, so a thrown refusal would reach the admin as a digest.
export async function deleteLead(input: unknown): Promise<DeleteLeadResult> {
  await requireRole(["admin"]);
  const p = archiveLeadSchema.parse(typeof input === "string" ? { lead_id: input } : input);
  // Make the lead unavailable first. Booking takes the same lead-row lock and
  // checks is_archived, so no appointment can appear after this snapshot while
  // Calendar cleanup runs outside the transaction.
  const appointments = await db.transaction().execute(async trx => {
    const lead = await trx.selectFrom("leads").select("id")
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirst();
    if (!lead) return null;
    // Phase 18 (E9): refuse before archiving anything. A lead with jobs is
    // business evidence, and a survivor holds its merged leads' history.
    const blocker = await deleteLeadBlocker(trx, p.lead_id);
    if (blocker) return blocker;
    await trx.updateTable("leads").set({
      is_archived: true,
      updated_at: new Date(),
    }).where("id", "=", p.lead_id).execute();
    return trx.selectFrom("appointments").select("id")
      .where("lead_id", "=", p.lead_id).orderBy("id").execute();
  });

  if (!appointments) return { ok: false, error: "This lead no longer exists." };
  if (typeof appointments === "string") return { ok: false, error: appointments };

  const cleanup = await Promise.all(
    appointments.map(appointment => unsyncAppointment(appointment.id)),
  );
  const failed = cleanup.find(result => !result.ok);
  if (failed && !failed.ok) {
    return { ok: false, error: `Lead was archived but not deleted because Calendar cleanup failed: ${failed.error}` };
  }

  const refusal = await runAtomic(() => db.transaction().execute(async (trx): Promise<string | null> => {
    // Keep one lock order across the order/appointment workflow. Appointment
    // deletion updates linked order foreign keys, so lock orders first, then
    // appointments, then the lead.
    const orders = await trx.selectFrom("orders").select(["id", "lead_id"])
      .where(eb => eb.or([
        eb("lead_id", "=", p.lead_id),
        eb("appointment_id", "in",
          eb.selectFrom("appointments").select("id")
            .where("lead_id", "=", p.lead_id)),
      ]))
      .orderBy("id").forUpdate().execute();
    // A lead that sourced an order is business evidence: it may be archived,
    // never deleted. orders_lead_id_fkey is ON DELETE RESTRICT, so the
    // database refuses too; this check gives the admin a readable reason.
    if (orders.some(order => order.lead_id === p.lead_id)) {
      return abortWith("This lead has an order, so it cannot be deleted. Archive it instead.");
    }
    await trx.selectFrom("appointments").select("id")
      .where("lead_id", "=", p.lead_id)
      .orderBy("id").forUpdate().execute();
    const lead = await trx.selectFrom("leads").select("id")
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirst();
    if (!lead) return abortWith("This lead no longer exists.");
    await trx.deleteFrom("lead_interactions").where("lead_id", "=", p.lead_id).execute();
    await trx.deleteFrom("lead_stage_events").where("lead_id", "=", p.lead_id).execute();
    await sql`delete from lead_import_baselines where lead_id = ${p.lead_id}`.execute(trx);
    await trx.deleteFrom("lead_legacy_import").where("lead_id", "=", p.lead_id).execute();
    await trx.deleteFrom("appointments").where("lead_id", "=", p.lead_id).execute();
    await trx.deleteFrom("leads").where("id", "=", p.lead_id).executeTakeFirstOrThrow();
    return null;
  }));
  if (refusal) return { ok: false, error: refusal };
  revalidateLead(p.lead_id);
  return { ok: true };
}

export async function searchCustomers(term: string) {
  await requireRole(["consultant", "admin"]);
  const value = term.trim();
  if (value.length < 2) return [];
  const escaped = value.replace(/[%_]/g, "");
  const digits = value.replace(/\D/g, "");
  const useDigits = digits.length >= 4;
  // A full mobile in any format ("+65 …", spaces) also finds the customer by
  // identity key, e.g. a bare stored number for a prefixed pre-fill.
  const key = mobileKey(value);
  const rows = await sql<{
    id: string;
    name: string;
    mobile: string | null;
    email: string | null;
    telegram_chat_id: string | null;
    lead_id: string | null;
    lead_ref: string | null;
    order_count: string;
  }>`
    select
      c.id, c.name, c.mobile, c.email, c.telegram_chat_id,
      l.id as lead_id, l.lead_ref,
      (select count(*) from public.orders o where o.customer_id = c.id) as order_count
    from public.customers c
    left join lateral (
      select leads.id, leads.lead_ref
      from public.leads
      where leads.customer_id = c.id and ${liveLeadSql("leads")}
      order by case when leads.lead_status in ('Active', 'Unresponsive') then 0 else 1 end, leads.created_at desc
      limit 1
    ) l on true
    where c.merged_into_id is null
      and (
        c.name ilike ${`%${escaped}%`}
        or (${useDigits} and (
          regexp_replace(coalesce(c.mobile, ''), '\\D', '', 'g') like ${`%${digits}%`}
          or c.mobile_key like ${`%${digits}%`}
          or c.telegram_chat_id like ${`%${digits}%`}
        ))
        or (${key}::text is not null and c.mobile_key = ${key})
      )
    order by c.name
    limit 10
  `.execute(db);
  return rows.rows;
}

export async function getMarkAsWonContext(id: string) {
  await requireRole(["consultant", "admin"]);
  archiveLeadSchema.parse({ lead_id: id });
  // Phase 18D: the dialog names the lead by its customer.
  const lead = await db.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .select(["leads.id", "customers.name as name", "leads.lead_ref", "leads.funnel_stage", "leads.customer_id", "leads.is_archived", "leads.merged_into_lead_id", "leads.updated_at"])
    .where("leads.id", "=", id).executeTakeFirst();
  if (!lead || lead.is_archived || lead.merged_into_lead_id) return { ok: false as const, error: "This lead is no longer available." };
  const band = jobBand(await loadCurrentCycleJobs(db, id));
  const refusal = bandRefusalFor(band, "Won");
  return { ok: true as const, lead: {
    id: lead.id, name: lead.name, lead_ref: lead.lead_ref,
    funnel_stage: lead.funnel_stage, customer_id: lead.customer_id,
    is_archived: lead.is_archived, updated_at: lead.updated_at,
  }, refusal, followedJob: followedJobFor(band) };
}

// Phase 18 (C2): manual Won survives only for a deal closed outside the CRM —
// a lead with no live job in its current enquiry. It never links or touches an
// order; a quote's lead becomes Won when an admin records the deposit.
export async function markLeadAsWon(input: unknown): Promise<ActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  const p = markAsWonSchema.parse(input);
  const outcome: ActionResult = await withStageGuard("Won", () => runAtomicAction(() => db.transaction().execute(async (trx): Promise<ActionResult> => {
    const lead = await trx.selectFrom("leads")
      .select(["id", "funnel_stage", "is_archived", "merged_into_lead_id", "updated_at"])
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirst();
    if (!lead || lead.is_archived || lead.merged_into_lead_id) return { ok: false, error: "This lead is no longer available." };
    // A repeat submit after success finds the terminal state already reached.
    if (lead.funnel_stage === "Won") return { ok: true };
    if (lead.updated_at.getTime() !== p.expected_updated_at.getTime()) {
      return { ok: false, error: "This lead changed since you opened it. Reload the page before saving." };
    }
    const refused = await stageRefusal(trx, lead.id, lead.funnel_stage, "Won");
    if (refused) return refused;
    const now = new Date();
    await trx.updateTable("leads").set({
      funnel_stage: "Won", last_outcome: "Customer Confirmed",
      closure_reason: null, next_action_date: null, action_detail: null,
      dismissed_recommendations: sql`'{}'::text[]`,
      updated_at: now,
    }).where("id", "=", lead.id).execute();
    await trx.insertInto("lead_stage_events").values({
      lead_id: lead.id, from_stage: lead.funnel_stage, to_stage: "Won",
      changed_at: now, changed_by: session.user.id, source: "user",
    }).execute();
    await trx.insertInto("lead_interactions").values({
      lead_id: lead.id, occurred_at: now, direction: null,
      interaction_type: "Note",
      note: "Marked Won by hand — deal closed outside the CRM. No order is linked.",
      created_by: session.user.id,
    }).execute();
    return { ok: true };
  })));
  if (outcome.ok) revalidateLead(p.lead_id);
  return outcome;
}


export type ReopenQuote = { id: string; displayId: string; status: string; totalCents: number; declineRefusal: string | null; declinedReason?: string | null };
export type ReopenContext =
  | {
      ok: true;
      lead: { id: string; name: string; leadRef: string; funnelStage: string; closureReason: string | null; source: string | null; ownerId: string | null; updatedAt: string; cycle: number };
      liveQuotes: ReopenQuote[];
      declinedQuotes: ReopenQuote[];
      jobs: ReopenJob[];
      consultants: { id: string; full_name: string | null }[];
    }
  | { ok: false; error: string };
export type ReopenResult = { ok: true; consequence: string } | { ok: false; error: string; missing?: string[] };

async function loadReopenJobs(executor: typeof db | Transaction<DB>, leadId: string, lock: boolean) {
  const query = executor.selectFrom("orders")
    .select(["id", "display_id", "stage", "current_status", "created_at", "lead_cycle", "is_draft", "consultant_id", "declined_at", "declined_reason", "price_quoted_cents"])
    .where("lead_id", "=", leadId)
    .where("is_draft", "=", false)
    .orderBy("id");
  return lock ? query.forUpdate().execute() : query.execute();
}

/** Phase 18 §B: what the Reopen dialog shows for a closed lead. */
export async function getReopenContext(input: unknown): Promise<ReopenContext> {
  const session = await requireRole(["consultant", "admin"]);
  const parsed = reopenContextSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: REOPEN_UNAVAILABLE_MESSAGE };
  try {
    // Phase 18D: the dialog names the lead by its customer.
    const lead = await db.selectFrom("leads")
      .innerJoin("customers", "customers.id", "leads.customer_id")
      .select(["leads.id", "customers.name as name", "leads.lead_ref", "leads.funnel_stage", "leads.lead_status", "leads.closure_reason", "leads.source", "leads.owner_id", "leads.assigned_consultant_id", "leads.updated_at", "leads.cycle", "leads.is_archived", "leads.merged_into_lead_id"])
      .where("leads.id", "=", parsed.data.lead_id).executeTakeFirst();
    const refusal = reopenRefusal(lead);
    if (!lead || refusal) return { ok: false, error: refusal ?? REOPEN_UNAVAILABLE_MESSAGE };
    const jobs = await loadReopenJobs(db, lead.id, false);
    const ledgers = new Map(await Promise.all(liveOldQuotes(lead, jobs).map(async job => [job.id, await loadInvoiceLedger(job.id)] as const)));
    const consultants = await db.selectFrom("profiles").select(["id", "full_name"])
      .where("is_active", "=", true).where("role", "in", ["consultant", "admin"]).orderBy("full_name").execute();
    return {
      ok: true,
      lead: {
        id: lead.id, name: lead.name, leadRef: lead.lead_ref, funnelStage: lead.funnel_stage,
        closureReason: lead.closure_reason, source: lead.source,
        ownerId: lead.assigned_consultant_id ?? lead.owner_id,
        updatedAt: new Date(lead.updated_at).toISOString(), cycle: lead.cycle,
      },
      liveQuotes: liveOldQuotes(lead, jobs).map(job => ({
        id: job.id, displayId: job.display_id,
        status: job.current_status === "quotation_sent" ? "Quote — sent" : "Quote — draft",
        totalCents: (jobs.find(row => row.id === job.id)?.price_quoted_cents) ?? 0,
        declineRefusal: declineRoleRefusal(session.profile.role, session.user.id, jobs.find(row => row.id === job.id)!)
          ?? declineLedgerRefusal(ledgers.get(job.id), session.profile.role),
      })),
      declinedQuotes: declinedOldQuotes(lead, jobs).map(job => ({
        id: job.id, displayId: job.display_id,
        status: job.current_status === "quotation_sent" ? "Quote — sent" : "Quote — draft",
        totalCents: (jobs.find(row => row.id === job.id)?.price_quoted_cents) ?? 0,
        declineRefusal: null,
        declinedReason: jobs.find(row => row.id === job.id)?.declined_reason ?? null,
      })),
      jobs: jobs.map(job => ({ id: job.id, display_id: job.display_id, stage: job.stage, current_status: job.current_status, created_at: new Date(job.created_at).toISOString(), lead_cycle: job.lead_cycle, is_draft: job.is_draft })),
      consultants,
    };
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not load this lead. Please try again.") };
  }
}

/**
 * Phase 18 §B Reopen (any consultant or admin) on a Won / Lost / Not
 * Qualified lead. One transaction, in the spec's statement order: the lead
 * first (cycle + 1, Qualify Lead, cleared closure/outcome/dismissals, due
 * today SG, source, owner), then the `reopened` event, then the declines the
 * user chose (in the closing enquiry), then one UPDATE per carried or
 * brought-back job (lead_cycle and declined_* together). The cycle trigger
 * refreshes the follow-up count, so the new enquiry starts with none.
 */
export async function reopenLead(input: unknown): Promise<ReopenResult> {
  const session = await requireRole(["consultant", "admin"]);
  const parsed = reopenLeadSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the reopen details." };
  const p = parsed.data;
  try {
    const outcome = await runAtomic(() => db.transaction().execute(async (trx): Promise<ReopenResult> => {
      // E-S5 lock order, as every other job writer: the jobs first, then the
      // lead. A job that joined the lead in between is caught below.
      const jobs = await loadReopenJobs(trx, p.lead_id, true);
      const lead = await trx.selectFrom("leads")
        .select(["id", "funnel_stage", "lead_status", "is_archived", "merged_into_lead_id", "cycle", "updated_at", "closure_reason", "source", "owner_id", "assigned_consultant_id"])
        .where("id", "=", p.lead_id).forUpdate().executeTakeFirst();
      if (!lead) return { ok: false, error: REOPEN_UNAVAILABLE_MESSAGE };
      const settled = await loadReopenJobs(trx, lead.id, false);
      if (settled.map(row => row.id).join() !== jobs.map(row => row.id).join()) return { ok: false, error: REOPEN_CHOICE_STALE_MESSAGE };
      const refusal = reopenRefusal(lead);
      if (refusal) return { ok: false, error: refusal };
      if (Math.floor(lead.updated_at.getTime()) !== Math.floor(p.expected_updated_at.getTime())) {
        return { ok: false, error: REOPEN_STALE_MESSAGE };
      }
      const owner = await trx.selectFrom("profiles").select("id")
        .where("id", "=", p.owner_id).where("is_active", "=", true).where("role", "in", ["consultant", "admin"]).executeTakeFirst();
      if (!owner) return { ok: false, error: "Select an active owner." };
      const plan = planReopen(lead, jobs, p.live_quotes, p.bring_back);
      if (!plan.ok) return plan;
      // Every decline is checked (role, ownership, invoice ledger) before any write.
      for (const choice of plan.decline) {
        const job = jobs.find(row => row.id === choice.orderId)!;
        const refused = declineRoleRefusal(session.profile.role, session.user.id, job)
          ?? declineLedgerRefusal(await loadInvoiceLedger(job.id, trx, true), session.profile.role);
        if (refused) return { ok: false, error: `${job.display_id}: ${refused}` };
      }
      // PM 3: the event keeps what Reopen overwrites (closure reason, source, owner).
      const priorOwnerId = lead.assigned_consultant_id ?? lead.owner_id;
      const priorOwner = priorOwnerId
        ? await trx.selectFrom("profiles").select("full_name").where("id", "=", priorOwnerId).executeTakeFirst()
        : undefined;
      const now = new Date();
      // 1. The lead first, so derive writes a new-enquiry event and the guard
      //    never sees a stale cycle.
      await trx.updateTable("leads").set({
        cycle: plan.newCycle,
        funnel_stage: "Qualify Lead",
        closure_reason: null,
        last_outcome: null,
        dismissed_recommendations: sql`'{}'::text[]`,
        next_action_date: todayInSingapore(),
        source: p.source,
        owner_id: p.owner_id,
        assigned_consultant_id: p.owner_id,
        updated_at: now,
      }).where("id", "=", lead.id).execute();
      // 2. The reopened marker carries the stage the enquiry ended in (E5).
      await trx.insertInto("lead_stage_events").values({
        lead_id: lead.id,
        cycle: plan.newCycle,
        kind: "reopened",
        from_stage: lead.funnel_stage,
        to_stage: lead.funnel_stage,
        changed_at: now,
        changed_by: session.user.id,
        source: "user",
        counts_as_appointment_conversion: false,
        note: `Source: ${p.source}${p.note ? `. ${p.note.replace(/[.\s]+$/, "")}` : ""}. Previous enquiry: ${priorEnquiryFacts(lead, priorOwner?.full_name ?? null)}.`,
      }).execute();
      // 3. Declines stay in the enquiry that closed.
      for (const choice of plan.decline) {
        const job = jobs.find(row => row.id === choice.orderId)!;
        await writeQuoteDecline(trx, { orderId: job.id, currentStatus: job.current_status, reason: choice.reason, note: "Declined when the lead was reopened", actorId: session.user.id, now });
      }
      // 4. One UPDATE per carried / brought-back job, each after its note.
      for (const orderId of plan.carry) {
        const job = jobs.find(row => row.id === orderId)!;
        await trx.insertInto("order_status_events").values({
          order_id: job.id, status: job.current_status,
          note: "[QUOTE CARRIED] Carried into the new enquiry when the lead was reopened",
          created_by: session.user.id,
        }).execute();
        await trx.updateTable("orders").set({ lead_cycle: plan.newCycle, updated_at: now }).where("id", "=", job.id).execute();
      }
      for (const orderId of plan.bringBack) {
        const job = jobs.find(row => row.id === orderId)!;
        await writeQuoteUndecline(trx, {
          orderId: job.id, currentStatus: job.current_status,
          note: "[QUOTE UN-DECLINED] Brought back when the lead was reopened",
          actorId: session.user.id, carryToCycle: plan.newCycle, now,
        });
      }
      return { ok: true, consequence: plan.consequence };
    }));
    if (outcome.ok) {
      revalidateLead(p.lead_id);
      revalidatePath("/orders");
      revalidatePath("/customers");
    }
    return outcome;
  } catch (error) {
    const guard = guardErrorMessage(error, "Qualify Lead");
    if (guard) return { ok: false, error: guard };
    return { ok: false, error: actionErrorMessage(error, "Could not reopen this lead. Please try again.") };
  }
}
