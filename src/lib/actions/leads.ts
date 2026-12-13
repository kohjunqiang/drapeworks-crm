"use server";
import "server-only";
import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { sql, type Transaction } from "kysely";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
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
import { statusIndex, STATUS_LABELS } from "@/lib/status-flow";
import { archiveLeadSchema, leadCreateSchema, leadDetailsSchema, leadQuickEditSchema, logUpdateSchema, markAsWonSchema, recommendationSchema, wonOrderSearchSchema } from "@/lib/validation/lead";
import { UserFacingError } from "@/lib/user-facing-error";
import { loadPastCustomers } from "@/lib/customers/past-customer";
import { mobileKey } from "@/lib/customers/identity-key";

const nextLeadRef = () => `MN-${Date.now()}-${randomBytes(3).toString("hex")}`;
type IdentityCollisionResult = CustomerCollisionInfo;
type ActionResult = { ok: true; savedAs?: string } | { ok: false; error: string; conflict?: { leadId: string; leadRef: string }; collision?: IdentityCollisionResult };
const revalidateLead = (id: string) => {
  revalidatePath("/queue"); revalidatePath("/leads");
  revalidatePath(`/leads/${id}`); revalidatePath(`/leads/${id}/edit`);
};

type LeadForIdentity = {
  id: string;
  customer_id: string | null;
  name: string;
  mobile: string | null;
  telegram_chat_id: string | null;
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

  // A lead from before repair step 2 has no customer yet: resolving one is an
  // automatic match (find-or-create), not a repoint, and never renames it.
  if (!args.lead.customer_id) {
    const resolved = await findOrCreateCustomer(trx, {
      name: args.name ?? args.lead.name,
      mobile: args.mobile !== undefined ? args.mobile : args.lead.mobile,
      telegramChatId: args.lead.telegram_chat_id,
      createdBy: args.actorId,
    });
    return { ok: true, customerId: resolved.customerId, zohoCustomerId: null, appointmentIds: [] };
  }

  let customerId = args.lead.customer_id;
  const appointmentIds: string[] = [];
  const collision = await mobileEditCollision(trx, customerId, args.mobile, args.lead.mobile);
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
      ...(args.name !== undefined ? { name: args.lead.name } : {}),
      ...(args.mobile !== undefined ? { mobile: args.lead.mobile } : {}),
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
  const lead = await db.selectFrom("leads").selectAll().select([
    sql<string | null>`next_action_date::text`.as("next_action_date_text"),
    sql<string | null>`move_in_date::text`.as("move_in_date_text"),
  ]).where("id", "=", id).executeTakeFirstOrThrow();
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
  return { lead: { ...lead,
    created_date_text: date(lead.created_at), initiated_date_text: date(lead.first_initiated_at),
    last_contact_date_text: date(lead.last_contact_at), last_response_date_text: date(lead.last_customer_response_at),
    buying_readiness: deriveBuyingReadiness(lead.funnel_stage),
    days_to_move_in: deriveDaysToMoveIn(lead.move_in_date_text, todayInSingapore()),
    action_required: actionRequired, due_status: deriveDueStatus(actionRequired, lead.next_action_date_text, todayInSingapore()),
    follow_up_label: leadFollowUpLabel({ funnelStage: lead.funnel_stage, isArchived: lead.is_archived, lastCompletedAt: lastCompletedAppointment?.last_at ?? null, today: todayInSingapore() }),
  }, interactions, appointment: appointmentWithEstimate, calendarConfigured: isCalendarConfigured(),
    customer: customer ?? null, pastCustomer: pastCustomers.has(id), ownerName: profiles.find(person => person.id === (lead.assigned_consultant_id ?? lead.owner_id))?.full_name ?? "Unassigned",
    consultants: profiles.filter(person => person.is_active && (person.role === "admin" || person.role === "consultant")),
  };
}

export async function createLead(input: unknown): Promise<{ ok: true; id: string; savedAs?: string } | { ok: false; error: string; conflict?: { leadId: string; leadRef: string } }> {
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
      .where("is_archived", "=", false)
      .orderBy(sql`case when lead_status in ('Active', 'Unresponsive') then 0 else 1 end`)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (existingLead && (existingLead.lead_status === "Active" || existingLead.lead_status === "Unresponsive")) {
      return abortWith({ ok: false as const, error: `${identity.savedName} already has an open lead ${existingLead.lead_ref}`, conflict: { leadId: existingLead.id, leadRef: existingLead.lead_ref } });
    }
    if (existingLead) {
      return abortWith({ ok: false as const, error: `${identity.savedName} already has lead ${existingLead.lead_ref}. Open it and change its stage to continue.`, conflict: { leadId: existingLead.id, leadRef: existingLead.lead_ref } });
    }
    const row = await trx.insertInto("leads").values({
      renovation_buying_stage: p.renovation_buying_stage ?? null, engagement_quality: p.engagement_quality ?? null,
      latest_quote_cents: p.latest_quote_sgd == null ? null : Math.round(p.latest_quote_sgd * 100),
      lead_ref: nextLeadRef(), name: p.name, mobile: p.mobile ?? null,
      telegram_chat_id: p.telegram_chat_id ?? null,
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
  await db.transaction().execute(async (trx) => {
    const before = await trx.selectFrom("leads")
      .select(["funnel_stage", "last_outcome", "quote_valid_days"])
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirstOrThrow();
    const quoteDate = p.quotation_sent_date
      ? new Date(`${p.quotation_sent_date}T00:00:00+08:00`) : undefined;
    const recommendationChanged = before.funnel_stage !== p.funnel_stage ||
      before.last_outcome !== p.last_outcome || quoteDate !== undefined ||
      before.quote_valid_days !== p.quote_valid_days;
    const updated = await trx.updateTable("leads").set({
      funnel_stage: p.funnel_stage, last_outcome: p.last_outcome,
      next_action_date: p.next_action_date ?? null,
      action_detail: p.action_detail ?? null,
      interaction_summary: p.interaction_summary ?? null,
      ...(p.funnel_stage === "Lost" || p.funnel_stage === "Not Qualified"
        ? { closure_reason: p.closure_reason! } : {}),
      ...(p.latest_quote_sgd !== undefined
        ? { latest_quote_cents: Math.round(p.latest_quote_sgd * 100) } : {}),
      ...(p.quotation_breakdown !== undefined
        ? { quotation_breakdown: p.quotation_breakdown } : {}),
      ...(quoteDate ? { quotation_sent_at: quoteDate } : {}),
      quote_valid_days: p.quote_valid_days,
      ...(recommendationChanged ? { dismissed_recommendations: sql`'{}'::text[]` } : {}),
      updated_at: new Date(),
    }).where("id", "=", p.lead_id)
      .where(sql<boolean>`date_trunc('milliseconds', updated_at) = ${p.expected_updated_at}`)
      .returning("id").executeTakeFirst();
    if (!updated) throw new Error("This lead changed since you opened it. Close and reopen it before saving.");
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
  });
  revalidateLead(p.lead_id);
  return { ok: true };
}

export async function editLeadDetails(input: unknown): Promise<ActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  const p = leadDetailsSchema.parse(input);
  const { id, expected_updated_at, owner_id, latest_quote_sgd, link_customer_id, ...fields } = p;
  let zohoCustomerId: string | null = null;
  let appointmentIds: string[] = [];
  const outcome: ActionResult = await runAtomicAction(() => db.transaction().execute(async (trx): Promise<ActionResult> => {
    const before = await trx.selectFrom("leads").select(["id", "updated_at", "move_in_date", "funnel_stage", "name", "mobile", "telegram_chat_id", "customer_id"])
      .where("id", "=", id).forUpdate().executeTakeFirstOrThrow();
    if (Math.floor(before.updated_at.getTime()) !== Math.floor(expected_updated_at.getTime())) {
      return { ok: false, error: "This lead changed since you opened it. Reload and try again." };
    }
    const identity = await resolveLeadCustomerForEdit(trx, {
      lead: before,
      name: fields.name,
      mobile: fields.mobile,
      linkCustomerId: link_customer_id,
      actorId: session.user.id,
      actorRole: session.profile.role === "admin" ? "admin" : "consultant",
    });
    if (!identity.ok) return abortWith(identity);
    zohoCustomerId = identity.zohoCustomerId;
    appointmentIds = identity.appointmentIds;

    const oldMoveIn = before.move_in_date ? String(before.move_in_date).slice(0, 10) : null;
    const moveInChanged = fields.move_in_date !== undefined && fields.move_in_date !== oldMoveIn;
    const row = await trx.updateTable("leads").set({
      ...fields, owner_id, assigned_consultant_id: owner_id,
      ...(identity.customerId !== before.customer_id ? { customer_id: identity.customerId } : {}),
      ...(latest_quote_sgd !== undefined ? { latest_quote_cents: latest_quote_sgd === null ? null : Math.round(latest_quote_sgd * 100) } : {}),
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
  }));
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
  const outcome: ActionResult = await runAtomicAction(() => db.transaction().execute(async (trx): Promise<ActionResult> => {
    const before = await trx.selectFrom("leads").select([
      "id", "updated_at", "funnel_stage", "last_outcome", "name", "mobile", "telegram_chat_id", "customer_id",
      sql<string | null>`move_in_date::text`.as("move_in_date"),
    ]).where("id", "=", p.id).forUpdate().executeTakeFirst();
    if (!before) return { ok: false, error: "Lead not found." };
    if (Math.floor(before.updated_at.getTime()) !== Math.floor(p.expected_updated_at.getTime())) {
      return { ok: false, error: "This lead changed since you opened it. Close and reopen it before saving." };
    }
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

    const row = await trx.updateTable("leads").set({
      ...(before.funnel_stage !== p.funnel_stage || before.move_in_date !== (p.move_in_date ?? null) || (p.last_outcome !== undefined && before.last_outcome !== p.last_outcome)
        ? { dismissed_recommendations: sql`'{}'::text[]` } : {}),
      owner_id: p.owner_id, assigned_consultant_id: p.owner_id,
      name: p.name, funnel_stage: p.funnel_stage,
      ...(identity.customerId !== before.customer_id ? { customer_id: identity.customerId } : {}),
      ...(p.renovation_buying_stage !== undefined ? { renovation_buying_stage: p.renovation_buying_stage } : {}),
      ...(p.engagement_quality !== undefined ? { engagement_quality: p.engagement_quality } : {}),
      ...(p.last_outcome !== undefined ? { last_outcome: p.last_outcome } : {}),
      ...(p.keys_collected !== undefined ? { keys_collected: p.keys_collected } : {}),
      ...(p.interaction_summary !== undefined ? { interaction_summary: p.interaction_summary } : {}),
      ...(p.latest_quote_note !== undefined ? { latest_quote_note: p.latest_quote_note } : {}),
      ...(p.quotation_breakdown !== undefined ? { quotation_breakdown: p.quotation_breakdown } : {}),
      ...(p.historical_summary !== undefined ? { historical_summary: p.historical_summary } : {}),
      ...(p.funnel_stage === "Lost" || p.funnel_stage === "Not Qualified" ? { closure_reason: p.closure_reason } : {}),
      next_action_date: p.next_action_date ?? null, move_in_date: p.move_in_date ?? null,
      latest_quote_cents: p.latest_quote_sgd === null ? null : Math.round(p.latest_quote_sgd * 100),
      action_detail: p.action_detail ?? null, mobile: p.mobile ?? null,
      development: p.development ?? null, contact_channel: p.contact_channel,
      source: p.source, primary_product: p.primary_product, updated_at: new Date(),
    }).where("id", "=", p.id)
      .returning("id").executeTakeFirst();
    if (!row) return abortWith({ ok: false as const, error: "This lead changed since you opened it. Close and reopen it before saving." });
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
  }));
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
  await db.transaction().execute(async (trx) => {
    const lead = await trx.selectFrom("leads").selectAll()
      .where("id", "=", p.lead_id).executeTakeFirstOrThrow();
    const recommendations = deriveRecommendations({
      ...lead,
      next_action_date: lead.next_action_date ? String(lead.next_action_date).slice(0, 10) as SgDate : null,
      move_in_date: lead.move_in_date ? String(lead.move_in_date).slice(0, 10) as SgDate : null,
      quotation_sent_at: lead.quotation_sent_at ? toSgDate(new Date(lead.quotation_sent_at)) : null,
    }, todayInSingapore());
    const recommendation = recommendations.find((item) => item.code === p.code);
    if (!recommendation?.suggestedStage) throw new Error("This recommendation cannot be accepted.");
    if (recommendation.suggestedStage === "Lost" && !p.closure_reason) {
      throw new Error("Select a closure reason before marking this lead Lost.");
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
  });
  revalidateLead(p.lead_id);
  return { ok: true };
}

export async function dismissRecommendation(input: unknown): Promise<ActionResult> {
  await requireRole(["consultant", "admin"]);
  const p = recommendationSchema.parse(input);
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
    await trx.updateTable("leads").set({
      is_archived: true,
      updated_at: new Date(),
    }).where("id", "=", p.lead_id).execute();
    return trx.selectFrom("appointments").select("id")
      .where("lead_id", "=", p.lead_id).orderBy("id").execute();
  });

  if (!appointments) return { ok: false, error: "This lead no longer exists." };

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
      where leads.customer_id = c.id and not leads.is_archived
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
  const row = await db.selectFrom("leads")
    .leftJoin("orders", "orders.lead_id", "leads.id")
    .leftJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "leads.id", "leads.name", "leads.lead_ref", "leads.funnel_stage",
      "leads.customer_id", "leads.is_archived", "leads.updated_at",
      "orders.id as order_id", "orders.display_id", "orders.order_reference",
      "orders.current_status", "orders.is_draft", "orders.appointment_id",
      "orders.customer_id as order_customer_id",
      "customers.name as order_customer_name",
      "customers.mobile as order_customer_mobile",
    ])
    .where("leads.id", "=", id).executeTakeFirst();
  if (!row) return { ok: false as const, error: "This lead is no longer available." };
  const linkedOrder = row.order_id ? {
    id: row.order_id, display_id: row.display_id,
    order_reference: row.order_reference, current_status: row.current_status!,
    is_draft: row.is_draft, appointment_id: row.appointment_id,
    lead_id: id, customer_id: row.order_customer_id!,
    customer_name: row.order_customer_name,
    customer_mobile: row.order_customer_mobile,
  } : null;
  return { ok: true as const, lead: {
    id: row.id, name: row.name, lead_ref: row.lead_ref,
    funnel_stage: row.funnel_stage, customer_id: row.customer_id,
    is_archived: row.is_archived, updated_at: row.updated_at,
  }, linkedOrder };
}

export async function searchWonLinkOrders(input: unknown) {
  await requireRole(["consultant", "admin"]);
  const p = wonOrderSearchSchema.parse(
    typeof input === "string" ? { term: input } : input,
  );
  const value = p.term.replace(/[%_]/g, "");
  if (value.length < 2) return [];
  return db.selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "orders.id", "orders.display_id", "orders.order_reference",
      "orders.current_status", "orders.is_draft", "orders.lead_id",
      "orders.appointment_id", "orders.customer_id",
      "customers.name as customer_name", "customers.mobile as customer_mobile",
    ])
    .where(eb => eb.or([
      eb("orders.display_id", "ilike", `%${value}%`),
      eb("orders.order_reference", "ilike", `%${value}%`),
      eb("customers.name", "ilike", `%${value}%`),
      eb("customers.mobile", "ilike", `%${value}%`),
    ]))
    .orderBy("orders.created_at", "desc").limit(15).execute();
}

// Manual Won is only ever an association change: the order must already carry
// a recorded deposit, and nothing about its pricing, manufacturing or status
// is touched. The dialog submits a confirmed choice; this transaction is the
// authority that re-checks every identity under locks.
export async function markLeadAsWon(input: unknown): Promise<ActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  const p = markAsWonSchema.parse(input);
  const touched: string[] = [];
  // Any refusal returned from inside the transaction aborts it, so a confirmed
  // Link merge never commits without the Mark as Won it was confirmed for.
  type WonFailure = string | { error: string; collision?: IdentityCollisionResult } | null;
  const error = await runAtomic<WonFailure>(() => db.transaction().execute(async (trx): Promise<WonFailure> => {
   const failure: WonFailure = await (async (): Promise<WonFailure> => {
    // Orders first (deterministic id order), then the lead — the same lock
    // order as the status actions so concurrent saves cannot deadlock.
    const orders = await trx.selectFrom("orders")
      .select(["id", "customer_id", "current_status", "is_draft", "lead_id",
        "display_id", "appointment_id"])
      .where(eb => eb.or([
        eb("id", "=", p.order_id), eb("lead_id", "=", p.lead_id),
      ]))
      .orderBy("id").forUpdate().execute();
    const lead = await trx.selectFrom("leads")
      .select(["id", "lead_ref", "funnel_stage", "customer_id", "is_archived", "updated_at"])
      .where("id", "=", p.lead_id).forUpdate().executeTakeFirst();
    if (!lead || lead.is_archived) {
      return "This lead is no longer available.";
    }
    const target = orders.find(order => order.id === p.order_id);
    if (!target) return "This order is no longer available.";
    // orders_lead_id_unique guarantees at most one linked order.
    const linked = orders.find(order => order.lead_id === lead.id);

    // A repeat submit after success finds the terminal state already reached;
    // return without writing so no duplicate audit rows appear.
    if (lead.funnel_stage === "Won") {
      return linked?.id === target.id ? null
        : "This lead is already marked Won.";
    }

    // Everything below is pre-write, so a stale view or a link that changed
    // under the dialog comes back as a structured reopen message rather than
    // an opaque failure — never a partial mutation.
    if (lead.updated_at.getTime() !== p.expected_updated_at.getTime()) {
      return "This lead changed since you opened it. Close and reopen it before saving.";
    }
    if ((linked?.id ?? null) !== (p.expected_linked_order_id ?? null)) {
      return "The order linked to this lead changed since you opened this. Close and reopen Mark as Won.";
    }

    if (target.is_draft) {
      return "This order is still a draft consultation. Finish the consultation and record the deposit before marking the lead Won.";
    }
    if (statusIndex(target.current_status) < statusIndex("deposit_received")) {
      return `Order ${target.display_id} is at ${STATUS_LABELS[target.current_status]}. Record the deposit on the order first, then mark the lead Won.`;
    }
    if (target.lead_id && target.lead_id !== lead.id) {
      return "This order is already linked to a different lead.";
    }
    let effectiveCustomerId = target.customer_id;
    if (lead.customer_id && lead.customer_id !== target.customer_id) {
      if (!p.link_customer_id) {
        const customer = await trx.selectFrom("customers").select(["id", "name"]).where("id", "=", target.customer_id).executeTakeFirst();
        const customerLead = await trx.selectFrom("leads").select(["id", "lead_ref"])
          .where("customer_id", "=", target.customer_id).where("is_archived", "=", false)
          .orderBy(sql`case when lead_status in ('Active', 'Unresponsive') then 0 else 1 end`)
          .orderBy("created_at", "desc").limit(1).executeTakeFirst();
        if (!customer) return "The selected order belongs to another customer. Reload and try again.";
        const described = await describeCollision(trx, lead.customer_id, {
          customerId: customer.id,
          name: customer.name,
          leadId: customerLead?.id ?? null,
          leadRef: customerLead?.lead_ref ?? null,
        }, session.profile.role === "admin" ? "admin" : "consultant");
        return {
          error: `The selected order belongs to another customer. ${described.error}`,
          collision: described.collision,
        };
      }
      if (p.link_customer_id !== target.customer_id) {
        return { error: "This customer match changed. Close and reopen Mark as Won." };
      }
      const linkedCustomers = await executeConfirmedCustomerLink(trx, {
        currentCustomerId: lead.customer_id,
        targetCustomerId: target.customer_id,
        actorId: session.user.id,
        actorRole: session.profile.role === "admin" ? "admin" : "consultant",
      });
      if (!linkedCustomers.ok) return { error: linkedCustomers.error };
      effectiveCustomerId = linkedCustomers.survivorId;
    }

    const targetAppointment = target.appointment_id
      ? await trx.selectFrom("appointments")
          .select(["lead_id", "customer_id"])
          .where("id", "=", target.appointment_id).executeTakeFirst()
      : undefined;
    if (target.appointment_id
        && (!targetAppointment
          || targetAppointment.lead_id !== lead.id
          || targetAppointment.customer_id !== effectiveCustomerId
          || (lead.customer_id !== null
            && targetAppointment.customer_id !== effectiveCustomerId))) {
      return "The selected order is tied to an appointment for a different lead or customer.";
    }

    if (linked && linked.id !== target.id) {
      // Unknown statuses fail CLOSED the same way the manufacturing lock
      // does: an unrecognised linked order is never treated as a replaceable
      // pre-deposit order.
      if (statusIndex(linked.current_status) < 0) {
        return `This lead is already linked to ${linked.display_id}, which is in an unrecognised status. Review that order before replacing the link.`;
      }
      if (statusIndex(linked.current_status) >= statusIndex("deposit_received")) {
        return `This lead is already linked to ${linked.display_id}, which has a recorded deposit. Confirm that order instead of replacing the link.`;
      }
      if (p.replace_linked_order !== true) {
        return `This lead is already linked to ${linked.display_id}, which has not reached Deposit Received. Confirm replacing that link before continuing.`;
      }
    }

    // The manufacturing lock ignores this update only for a transaction-local
    // staff actor, and only when lead_id alone differs on a locked order.
    await sql`select set_config('app.lead_link_actor', ${session.user.id}, true)`.execute(trx);

    if (lead.customer_id === null) {
      const conflicting = await trx.selectFrom("appointments")
        .select("id").where("lead_id", "=", lead.id)
        .where("customer_id", "!=", effectiveCustomerId).executeTakeFirst();
      if (conflicting) {
        return "This lead's appointment belongs to a different customer than the selected order.";
      }
    }

    const now = new Date();
    const updated = await trx.updateTable("leads").set({
      funnel_stage: "Won", last_outcome: "Customer Confirmed",
      closure_reason: null, next_action_date: null, action_detail: null,
      dismissed_recommendations: sql`'{}'::text[]`,
      ...(lead.customer_id !== effectiveCustomerId ? { customer_id: effectiveCustomerId } : {}),
      updated_at: now,
    }).where("id", "=", lead.id)
      // The token was checked under the row lock above; a confirmed Link
      // merge bumps updated_at on moved leads, so this write keys on id.
      .returning("id").executeTakeFirst();
    if (!updated) {
      // The locked-row check above normally catches this first; the predicate
      // keeps the version guard exact even under microsecond rounding.
      return "This lead changed since you opened it. Close and reopen it before saving.";
    }
    touched.push(target.id);

    // The linked order must be detached before the new link is written:
    // orders_lead_id_unique permits only one order per lead.
    if (linked && linked.id !== target.id) {
      await trx.updateTable("orders").set({ lead_id: null })
        .where("id", "=", linked.id).execute();
      await trx.insertInto("order_status_events").values({
        order_id: linked.id, status: linked.current_status,
        note: `[LEAD UNLINKED] Lead ${lead.lead_ref} was marked Won against order ${target.display_id}.`,
        created_by: session.user.id,
      }).execute();
      touched.push(linked.id);
    }
    if (target.lead_id !== lead.id) {
      await trx.updateTable("orders").set({ lead_id: lead.id })
        .where("id", "=", target.id).execute();
      await trx.insertInto("order_status_events").values({
        order_id: target.id, status: target.current_status,
        note: `[LEAD LINKED] Linked to lead ${lead.lead_ref}, which was marked Won.`,
        created_by: session.user.id,
      }).execute();
    }

    await trx.insertInto("lead_stage_events").values({
      lead_id: lead.id, from_stage: lead.funnel_stage, to_stage: "Won",
      changed_at: now, changed_by: session.user.id, source: "user",
    }).execute();
    await trx.insertInto("lead_interactions").values({
      lead_id: lead.id, occurred_at: now, direction: null,
      interaction_type: "Note",
      note: `Marked Won — linked order ${target.display_id} (${STATUS_LABELS[target.current_status]}) to this lead.${
        linked && linked.id !== target.id
          ? ` Replaced the earlier link to ${linked.display_id}.` : ""}`,
      created_by: session.user.id,
    }).execute();
    return null;
   })();
   if (failure !== null) return abortWith(failure);
   return null;
  })).catch((thrown: unknown): WonFailure => {
    // Deadlock / unique-key race / merged customer: readable, nothing written.
    const readable = identityWriteError(thrown);
    if (readable instanceof UserFacingError) return readable.message;
    throw thrown;
  });
  if (error) {
    if (typeof error === "string") return { ok: false, error };
    return { ok: false, error: error.error, collision: error.collision };
  }
  revalidateLead(p.lead_id);
  for (const orderId of touched) revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
  return { ok: true };
}
