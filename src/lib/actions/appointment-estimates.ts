"use server";

import "server-only";

import { revalidatePath } from "next/cache";
import { sql } from "kysely";

import { requireRole } from "@/lib/auth/require-role";
import { loadQuickQuoteData } from "@/lib/db/quick-quote";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import type { AppointmentStatus, Json } from "@/lib/db/schema";
import { CANCELLED_UPDATE_MESSAGE } from "@/lib/pricing/estimate-worksheet";
import { finalQuoteMetrics, quickQuote } from "@/lib/pricing/quick-quote";
import {
  attachEstimateSchema,
  invalidEstimateInputMessage,
  listAttachableAppointmentsSchema,
  removeEstimateSchema,
} from "@/lib/validation/appointment-estimate";

export type EstimateSummary = {
  finalPriceCents: number;
  updatedAt: Date;
  updatedByName: string;
  revision: number;
};

export type AttachableAppointment = {
  appointmentId: string;
  leadId: string;
  leadName: string;
  scheduledAt: Date;
  development: string | null;
  status: AppointmentStatus;
  isMine: boolean;
  existingEstimate: EstimateSummary | null;
};

export type ListAttachableAppointmentsResult =
  | { ok: true; appointments: AttachableAppointment[] };

export type AttachEstimateResult =
  | { ok: true; appointmentId: string; revision: number }
  | { ok: false; code: "prices_changed" }
  | {
      ok: false;
      code:
        | "invalid_input"
        | "pricing_unavailable"
        | "incomplete"
        | "appointment_unavailable";
      message: string;
    }
  | {
      ok: false;
      code: "estimate_changed";
      current: EstimateSummary | null;
    };

export type RemoveEstimateResult =
  | { ok: true; appointmentId: string; revision: number }
  | { ok: false; code: "invalid_input"; message: string }
  | { ok: false; code: "estimate_changed"; current: EstimateSummary | null };

const revalidateEstimatePaths = (leadId: string) => {
  revalidatePath("/queue");
  revalidatePath("/leads");
  revalidatePath(`/leads/${leadId}`);
};

const estimateSummary = (row: {
  final_price_cents: number;
  updated_at: Date;
  updated_by_name?: string | null;
  revision: number;
}): EstimateSummary => ({
  finalPriceCents: row.final_price_cents,
  updatedAt: new Date(row.updated_at),
  updatedByName: row.updated_by_name ?? "Unknown",
  revision: row.revision,
});

export async function listAttachableAppointments(input: unknown = {}): Promise<ListAttachableAppointmentsResult> {
  const session = await requireRole(["consultant", "admin"]);
  const parsed = listAttachableAppointmentsSchema.safeParse(input ?? {});
  const queryText = parsed.success ? parsed.data.query : undefined;
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  let query = db.selectFrom("appointments")
    .innerJoin("leads", "leads.id", "appointments.lead_id")
    // Phase 18D: the customer is the lead's identity, shown and searched.
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .leftJoin("appointment_estimates as estimate", (join) => join
      .onRef("estimate.appointment_id", "=", "appointments.id")
      .on("estimate.archived_at", "is", null))
    .leftJoin("profiles as estimate_updater", "estimate_updater.id", "estimate.updated_by")
    .select([
      "appointments.id as appointment_id",
      "appointments.lead_id",
      "appointments.scheduled_at",
      "appointments.development",
      "appointments.status",
      "customers.name as lead_name",
      "leads.assigned_consultant_id",
      "estimate.final_price_cents as estimate_final_price_cents",
      "estimate.updated_at as estimate_updated_at",
      "estimate.revision as estimate_revision",
      "estimate_updater.full_name as estimate_updated_by_name",
    ])
    .where(liveLeadSql())
    .where((eb) => eb.or([
      eb("appointments.status", "=", "scheduled"),
      eb.and([
        eb("appointments.status", "=", "completed"),
        eb("appointments.scheduled_at", ">=", cutoff),
      ]),
    ]))
    .where(sql<boolean>`not exists (
      select 1 from public.appointments newer
      where newer.lead_id = appointments.lead_id
        and (
          newer.created_at > appointments.created_at
          or (newer.created_at = appointments.created_at and newer.id > appointments.id)
        )
    )`)
    .orderBy("appointments.scheduled_at", "desc")
    .limit(100);

  if (queryText) {
    const escaped = queryText.replace(/[\\%_]/g, (character) => `\\${character}`);
    query = query.where("customers.name", "ilike", `%${escaped}%`);
  }

  const rows = await query.execute();
  return {
    ok: true,
    appointments: rows.map((row) => ({
      appointmentId: row.appointment_id,
      leadId: row.lead_id,
      leadName: row.lead_name,
      scheduledAt: new Date(row.scheduled_at),
      development: row.development,
      status: row.status,
      isMine: row.assigned_consultant_id === session.user.id,
      existingEstimate: row.estimate_final_price_cents === null
        ? null
        : {
            finalPriceCents: row.estimate_final_price_cents,
            updatedAt: new Date(row.estimate_updated_at!),
            updatedByName: row.estimate_updated_by_name ?? "Unknown",
            revision: row.estimate_revision!,
          },
    })),
  };
}

export async function attachEstimate(input: unknown): Promise<AttachEstimateResult> {
  const session = await requireRole(["consultant", "admin"]);
  const parsedInput = attachEstimateSchema.safeParse(input);
  if (!parsedInput.success) {
    return { ok: false, code: "invalid_input", message: invalidEstimateInputMessage(parsedInput.error) };
  }
  const parsed = parsedInput.data;

  const data = await loadQuickQuoteData();
  if (!data) {
    return { ok: false, code: "pricing_unavailable", message: "Pricing is unavailable right now. Try again later." };
  }

  let result: ReturnType<typeof quickQuote>;
  try {
    result = quickQuote(parsed.values, data);
  } catch {
    return { ok: false, code: "invalid_input", message: "That worksheet could not be read." };
  }

  const metrics = finalQuoteMetrics(
    result.quote.discountedSaleSgdCents,
    result.quote.netCostSgdCents,
    parsed.override,
    result.complete,
  );
  if (!result.complete || !metrics.valid || metrics.cents === null || metrics.margin === null) {
    return { ok: false, code: "incomplete", message: "Complete the estimate before attaching it." };
  }
  if (
    result.quote.discountedSaleSgdCents !== parsed.expectedCalculatedCents
    || result.quote.netCostSgdCents !== parsed.expectedNetCostCents
  ) {
    return { ok: false, code: "prices_changed" };
  }
  const moneyIsIntegerCents = [
    result.quote.discountedSaleSgdCents,
    metrics.cents,
    result.quote.netCostSgdCents,
  ].every((value) => Number.isInteger(value) && value >= 0 && value <= 2147483647);
  if (!moneyIsIntegerCents || !Number.isInteger(metrics.margin) || metrics.margin < -2147483648 || metrics.margin > 2147483647) {
    return { ok: false, code: "invalid_input", message: "That estimate is outside the supported price range." };
  }

  let leadId: string | null = null;
  const outcome = await db.transaction().execute(async (trx): Promise<AttachEstimateResult & { leadId?: string }> => {
    const appointment = await trx.selectFrom("appointments")
      .innerJoin("leads", "leads.id", "appointments.lead_id")
      .select([
        "appointments.id",
        "appointments.lead_id",
        "appointments.status",
        "leads.is_archived",
      ])
      .where("appointments.id", "=", parsed.appointmentId)
      .forUpdate(["appointments", "leads"])
      .executeTakeFirst();

    if (!appointment) {
      return { ok: false, code: "appointment_unavailable", message: "That appointment is no longer available." };
    }
    if (appointment.status !== "scheduled" && appointment.status !== "completed") {
      return { ok: false, code: "appointment_unavailable", message: `${CANCELLED_UPDATE_MESSAGE}.` };
    }
    if (appointment.is_archived) {
      return { ok: false, code: "appointment_unavailable", message: "This lead is archived, so its appointment cannot take an estimate." };
    }

    const newest = await trx.selectFrom("appointments")
      .select("id")
      .where("lead_id", "=", appointment.lead_id)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    if (newest?.id !== appointment.id) {
      return { ok: false, code: "appointment_unavailable", message: "Only the lead's newest appointment can take an estimate." };
    }

    const existing = await trx.selectFrom("appointment_estimates")
      .leftJoin("profiles", "profiles.id", "appointment_estimates.updated_by")
      .select([
        "appointment_estimates.id",
        "appointment_estimates.final_price_cents",
        "appointment_estimates.updated_at",
        "appointment_estimates.revision",
        "appointment_estimates.archived_at",
        "profiles.full_name as updated_by_name",
      ])
      .where("appointment_estimates.appointment_id", "=", appointment.id)
      .forUpdate("appointment_estimates")
      .executeTakeFirst();

    const archived = existing?.archived_at != null;
    const revisionMatches = existing
      ? archived
        ? parsed.expectedRevision === null
        : parsed.expectedRevision === existing.revision
      : parsed.expectedRevision === null;
    if (!revisionMatches) {
      return {
        ok: false,
        code: "estimate_changed",
        current: existing && !archived ? estimateSummary(existing) : null,
      };
    }

    const worksheet = {
      version: 1,
      values: parsed.values,
      override: parsed.override,
    } as unknown as Json;
    const stored = {
      worksheet,
      calculated_price_cents: result.quote.discountedSaleSgdCents,
      final_price_cents: metrics.cents!,
      net_cost_cents: result.quote.netCostSgdCents,
      margin_bps: metrics.margin!,
      updated_by: session.user.id,
    };

    let revision = 1;
    if (existing) {
      revision = existing.revision + 1;
      await trx.updateTable("appointment_estimates")
        .set({
          ...stored,
          revision,
          archived_at: null,
        })
        .where("appointment_id", "=", appointment.id)
        .execute();
    } else {
      await trx.insertInto("appointment_estimates")
        .values({
          appointment_id: appointment.id,
          ...stored,
          revision,
          archived_at: null,
          created_by: session.user.id,
        })
        .execute();
    }

    return { ok: true, appointmentId: appointment.id, revision, leadId: appointment.lead_id };
  });

  if (!outcome.ok) return outcome;
  leadId = outcome.leadId ?? null;
  if (leadId) revalidateEstimatePaths(leadId);
  return { ok: true, appointmentId: outcome.appointmentId, revision: outcome.revision };
}

export async function removeEstimate(input: unknown): Promise<RemoveEstimateResult> {
  const session = await requireRole(["consultant", "admin"]);
  const parsedInput = removeEstimateSchema.safeParse(input);
  if (!parsedInput.success) {
    return { ok: false, code: "invalid_input", message: invalidEstimateInputMessage(parsedInput.error) };
  }
  const parsed = parsedInput.data;

  let leadId: string | null = null;
  const outcome = await db.transaction().execute(async (trx): Promise<RemoveEstimateResult & { leadId?: string }> => {
    const existing = await trx.selectFrom("appointment_estimates")
      .innerJoin("appointments", "appointments.id", "appointment_estimates.appointment_id")
      .leftJoin("profiles", "profiles.id", "appointment_estimates.updated_by")
      .select([
        "appointment_estimates.id",
        "appointment_estimates.final_price_cents",
        "appointment_estimates.updated_at",
        "appointment_estimates.revision",
        "appointment_estimates.archived_at",
        "profiles.full_name as updated_by_name",
        "appointments.lead_id",
      ])
      .where("appointment_estimates.appointment_id", "=", parsed.appointmentId)
      .forUpdate("appointment_estimates")
      .executeTakeFirst();

    if (!existing || existing.archived_at) {
      return {
        ok: false,
        code: "estimate_changed",
        current: null,
      };
    }
    if (existing.revision !== parsed.expectedRevision) {
      return {
        ok: false,
        code: "estimate_changed",
        current: estimateSummary(existing),
      };
    }

    const revision = existing.revision + 1;
    await trx.updateTable("appointment_estimates")
      .set({ archived_at: new Date(), updated_by: session.user.id, revision })
      .where("appointment_id", "=", parsed.appointmentId)
      .execute();
    return {
      ok: true,
      appointmentId: parsed.appointmentId,
      revision,
      leadId: existing.lead_id,
    };
  });

  if (!outcome.ok) return outcome;
  leadId = outcome.leadId ?? null;
  if (leadId) revalidateEstimatePaths(leadId);
  return { ok: true, appointmentId: outcome.appointmentId, revision: outcome.revision };
}
