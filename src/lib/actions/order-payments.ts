'use server';

import "server-only";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireRole } from "@/lib/auth/require-role";
import { todayInSingapore } from "@/lib/leads/sg-date";
import {
  adoptZohoPaymentCore,
  listUnknownZohoPaymentsCore,
  recordSettlementCore,
  restoreVoidedPaymentCore,
  voidPaymentCore,
  type AdoptZohoPaymentResult,
  type ListUnknownZohoPaymentsResult,
  type PaymentAdjustmentResult,
  type RecordSettlementResult,
} from "@/lib/payments/adjust";
import {
  recheckPaymentCore,
  recordBalancePaymentCore,
  type RecheckPaymentResult,
  type RecordBalancePaymentResult,
} from "@/lib/payments/balance";
import { actionErrorMessage } from "@/lib/user-facing-error";

const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Enter a valid date").refine((value) => value <= todayInSingapore(), "The date cannot be after today");

const recordBalanceSchema = z.object({
  orderId: z.string().uuid(),
  amountCents: z.number().int().positive(),
  receivedOn: calendarDate,
  note: z.string().trim().min(1).max(2000).optional(),
  submissionKey: z.string().uuid(),
});

const recheckSchema = z.object({
  paymentId: z.string().uuid(),
});

const listUnknownSchema = z.object({
  orderId: z.string().uuid(),
});

const adoptSchema = z.object({
  orderId: z.string().uuid(),
  paymentId: z.string().trim().min(1).max(100),
  kind: z.enum(["balance", "other", "deposit"]),
});

const reasonSchema = z.string().trim().min(1, "Enter a reason").max(500, "Keep the reason under 500 characters");

const voidSchema = z.object({
  paymentId: z.string().uuid(),
  reason: reasonSchema,
});

const settlementSchema = z.object({
  orderId: z.string().uuid(),
  reason: reasonSchema,
});

const restoreSchema = z.object({
  paymentId: z.string().uuid(),
  reason: reasonSchema,
});

function revalidatePaymentPaths(orderId: string | undefined) {
  if (!orderId) return;
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
}

export async function recordBalancePayment(input: unknown): Promise<RecordBalancePaymentResult> {
  const session = await requireRole(["admin"]);
  const parsed = recordBalanceSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the payment details." };

  try {
    const result = await recordBalancePaymentCore(parsed.data, session.user.id);
    revalidatePaymentPaths(result.orderId);
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not record the balance. Please try again.") };
  }
}

export async function recheckPayment(input: unknown): Promise<RecheckPaymentResult> {
  const session = await requireRole(["admin"]);
  const parsed = recheckSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the payment." };

  try {
    const result = await recheckPaymentCore(parsed.data.paymentId, session.user.id);
    revalidatePaymentPaths(result.orderId);
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not check the payment. Please try again.") };
  }
}

export async function listUnknownZohoPayments(input: unknown): Promise<ListUnknownZohoPaymentsResult> {
  await requireRole(["admin"]);
  const parsed = listUnknownSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the order." };

  try {
    return await listUnknownZohoPaymentsCore(parsed.data.orderId);
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not check Zoho Books. Please try again.") };
  }
}

export async function adoptZohoPayment(input: unknown): Promise<AdoptZohoPaymentResult> {
  const session = await requireRole(["admin"]);
  const parsed = adoptSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the Zoho payment." };

  try {
    const result = await adoptZohoPaymentCore(parsed.data, session.user.id);
    revalidatePaymentPaths(result.orderId);
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not adopt the Zoho payment. Please try again.") };
  }
}

export async function voidPayment(input: unknown): Promise<PaymentAdjustmentResult> {
  const session = await requireRole(["admin"]);
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the payment." };

  try {
    const result = await voidPaymentCore(parsed.data, session.user.id);
    revalidatePaymentPaths(result.orderId);
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not void the payment. Please try again.") };
  }
}

export async function recordSettlement(input: unknown): Promise<RecordSettlementResult> {
  const session = await requireRole(["admin"]);
  const parsed = settlementSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the settlement." };

  try {
    const result = await recordSettlementCore(parsed.data, session.user.id);
    revalidatePaymentPaths(result.orderId);
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not record the settlement. Please try again.") };
  }
}

export async function restoreVoidedPayment(input: unknown): Promise<PaymentAdjustmentResult> {
  const session = await requireRole(["admin"]);
  const parsed = restoreSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the payment." };

  try {
    const result = await restoreVoidedPaymentCore(parsed.data, session.user.id);
    revalidatePaymentPaths(result.orderId);
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not restore the payment. Please try again.") };
  }
}
