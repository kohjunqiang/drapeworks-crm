"use server";

import "server-only";

import { revalidatePath } from "next/cache";
import { sql } from "kysely";
import { z } from "zod";

import { requireRole, requireSession } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import {
  assertInvoiceDepositReview,
  prepareInvoiceDepositReview,
} from "@/lib/invoices/service";
import {
  depositPaymentInFlight,
  PAYMENT_IN_FLIGHT_MESSAGE,
} from "@/lib/invoices/payment-guard";
import type { FulfilmentStatus } from "@/lib/db/schema";
import { normalizeFreightNumber } from "@/lib/logistics/freight";
import { loadOrderShipmentState } from "@/lib/logistics/load";
import { reconcileFulfilmentStatus } from "@/lib/logistics/reconcile";
import { todayInSingapore } from "@/lib/leads/sg-date";
import {
  COMPLETION_IN_FLIGHT_MESSAGE,
  completionGuardErrorMessage,
  completionInvoiceMismatchMessage,
  completionOutstandingMessage,
} from "@/lib/payments/completion-guard";
import { loadIsLegacyOrder } from "@/lib/payments/legacy";
import { loadOrderMoney } from "@/lib/payments/money";

import {
  requiresLocalDelivery,
  SHIPMENT_CATEGORIES,
  validateAllShipmentsArrived,
  validateShipmentNumbersForTransition,
} from "@/lib/logistics/shipments";
import { STATUS_FLOW } from "@/lib/status-flow";
import { assertDepositAllowed, assertOrderVisible, DECLINED_QUOTE_MESSAGE } from "@/lib/orders/visibility";
import { actionErrorMessage, UserFacingError } from "@/lib/user-facing-error";

const advanceSchema = z.object({
  orderId: z.string().uuid(),
  expectedStatus: z.custom<FulfilmentStatus>(
    (value) =>
      typeof value === "string" &&
      STATUS_FLOW.includes(value as FulfilmentStatus),
    "Order status invalid",
  ),
  note: z.string().max(2000).optional(),
  balanceReceivedConfirmed: z.boolean().optional(),
  invoiceReviewedDeposit: z.boolean().optional(),
  // The invoice-review fingerprint the user saw in the confirmation dialog.
  // Required in invoiceReviewedDeposit mode so a deposit that changed after
  // the dialog opened can never be confirmed unseen.
  invoiceFingerprint: z.string().min(1).max(200).optional(),
  reuseExistingPaymentId: z.string().min(1).max(200).optional(),
  shipmentNumbers: z.array(z.object({
    category: z.enum(SHIPMENT_CATEGORIES),
    localDeliveryNumber: z.string().trim().max(200).optional(),
    overseasFreightNumber: z.string().trim().min(1).max(200).optional(),
  })).max(SHIPMENT_CATEGORIES.length).optional(),
});

export async function advanceOrderStatus(input: unknown) {
  const session = await requireRole(["ops", "admin"]);
  const parsed = advanceSchema.parse(input);

  if (parsed.invoiceReviewedDeposit === true) {
    // Recording the deposit turns a quote into an order: admin only, refused
    // on a declined quote, checked before the invoice review reads Zoho.
    await assertDepositAllowed(db, session, parsed.orderId);
    await advanceInvoiceReviewedDeposit(parsed, session.user.id);
    // The lead follows the job through the database derive trigger.
    revalidatePath(`/orders/${parsed.orderId}`);
    revalidatePath("/orders");
    revalidatePath("/leads");
    return;
  }

  if (parsed.expectedStatus === "order_recorded") {
    throw new UserFacingError("Create, preview, and confirm the official quotation from the quotation workspace.");
  }

  if (parsed.expectedStatus === "quotation_sent") throw new UserFacingError("Verify the current order invoice and deposit in the invoice workspace.");

  await db.transaction().execute(async (trx) => {
    const order = await trx
      .selectFrom("orders")
      .select(["current_status", "is_draft", "stage", "price_quoted_cents", "deposit_cents", "product_line", "mesh_po_enabled"])
      .where("id", "=", parsed.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new UserFacingError("Order not found");
    assertOrderVisible(session, order);
    if (order.is_draft) {
      throw new UserFacingError(
        "Finish the consultation before advancing this order",
      );
    }
    if (order.current_status !== parsed.expectedStatus) {
      throw new UserFacingError("Order status already changed. Refresh and try again.");
    }
    // A flagged mesh order's two manufacturing transitions carry extra
    // invariants — frozen measurements into PO Ready, and a current mesh PO
    // into Sent to Vendor. Those live in the manufacturing workspace actions;
    // the generic one-click advance must not bypass them.
    if (
      order.product_line === "mesh" &&
      order.mesh_po_enabled === true &&
      (order.current_status === "deposit_received" || order.current_status === "po_ready")
    ) {
      throw new UserFacingError(
        "Use the manufacturing workspace for this mesh order. Measurements and the vendor handoff must be confirmed there.",
      );
    }
    if (order.current_status === "deposit_received" && await depositPaymentInFlight(trx, parsed.orderId)) {
      throw new UserFacingError(PAYMENT_IN_FLIGHT_MESSAGE);
    }
    const legacyOrder = order.current_status === "installation_completed"
      ? await loadIsLegacyOrder(trx, parsed.orderId)
      : false;
    if (order.current_status === "installation_completed") {
      if (legacyOrder) {
        if (parsed.balanceReceivedConfirmed !== true) {
          throw new UserFacingError("Confirm that the remaining balance has been received before completing this order.");
        }
      } else {
        const money = await loadOrderMoney(trx, parsed.orderId);
        if (!money) throw new UserFacingError("Order payment details are unavailable. Refresh.");
        if (money.inFlight) {
          throw new UserFacingError(COMPLETION_IN_FLIGHT_MESSAGE);
        }
        if (money.invoiceMismatch) {
          throw new UserFacingError(completionInvoiceMismatchMessage(
            money.invoicedCents ?? money.basisCents,
            money.quotedCents,
          ));
        }
        if (money.outstandingCents > 0) {
          throw new UserFacingError(completionOutstandingMessage(
            money.outstandingCents,
            session.profile.role,
          ));
        }
      }
    }

    const idx = STATUS_FLOW.indexOf(order.current_status);
    if (idx === -1) throw new UserFacingError("Order status invalid");
    if (idx === STATUS_FLOW.length - 1) throw new UserFacingError("Already completed");
    if (order.current_status === "delivered_checked") {
      const arrangement = await trx
        .selectFrom("fulfilment_arrangements")
        .select("id")
        .where("order_id", "=", parsed.orderId)
        .where("cancelled_at", "is", null)
        .executeTakeFirst();
      if (!arrangement) {
        throw new UserFacingError(
          "Arrange the installation date before moving to Fulfillment Arrangement",
        );
      }
    }

    const next = STATUS_FLOW[idx + 1];

    const trackingMode = order.current_status === "sent_to_vendor"
      ? "local" as const
      : order.current_status === "sent_logistic"
        ? "overseas" as const
        : null;
    let directOnlyLocalTransition = false;
    if (trackingMode) {
      const state = await loadOrderShipmentState(trx, parsed.orderId);
      directOnlyLocalTransition = trackingMode === "local" &&
        !state.shipments.some((shipment) =>
          requiresLocalDelivery(shipment.category));
      const submittedNumbers = parsed.shipmentNumbers?.map((number) => ({
        ...(state.shipments.find((row) => row.category === number.category) ?? {
          arrivedCheckedAt: null,
          arrivalNote: null,
          legacyLocalDeliveryNumber: null,
          legacyOverseasFreightNumber: null,
          source: "derived" as const,
          updatedAt: new Date(0),
        }),
        category: number.category,
        localDeliveryNumber: number.localDeliveryNumber ?? null,
        overseasFreightNumber: number.overseasFreightNumber ?? null,
        source: "derived" as const,
      }));
      // A checked arrival certifies the tracking numbers recorded against it.
      // A stale dialog must never clear or replace them — refresh for the
      // recorded values, or reopen the arrival check first. This runs before
      // the aggregate manifest validation so an arrived component's rewrite
      // reports its specific remedy rather than a generic missing-number error.
      for (const number of submittedNumbers ?? []) {
        const existing = state.shipments.find(
          (shipment) => shipment.category === number.category,
        );
        if (!existing?.arrivedCheckedAt || existing.notNeeded) continue;
        const localChanged =
          requiresLocalDelivery(number.category) &&
          number.localDeliveryNumber !== existing.localDeliveryNumber;
        const overseasChanged =
          trackingMode === "overseas" &&
          normalizeFreightNumber(number.overseasFreightNumber ?? "") !==
            normalizeFreightNumber(existing.overseasFreightNumber ?? "");
        if (localChanged || overseasChanged) {
          throw new UserFacingError(
            `${number.category} is already arrived and checked — refresh the order for its recorded numbers, or reopen the arrival before changing them.`,
          );
        }
      }
      const numbers = submittedNumbers ?? state.shipments;
      const validationError = validateShipmentNumbersForTransition(
        state.categories,
        numbers,
        trackingMode,
      );
      if (validationError) throw new UserFacingError(validationError);
      for (const number of submittedNumbers ?? []) {
        const existing = state.shipments.find(
          (shipment) => shipment.category === number.category,
        );
        if (existing?.notNeeded) continue;
        if (
          trackingMode === "local" &&
          !requiresLocalDelivery(number.category)
        ) continue;
        // Nothing new is ever recorded on a checked arrival — skipping also
        // leaves its source and updated_at untouched.
        if (existing?.arrivedCheckedAt) continue;
        const values = {
          order_id: parsed.orderId,
          category: number.category,
          local_delivery_number: requiresLocalDelivery(number.category)
            ? number.localDeliveryNumber ?? null
            : existing?.localDeliveryNumber ?? null,
          overseas_freight_number: trackingMode === "overseas"
            ? number.overseasFreightNumber
            : null,
          source: "derived" as const,
        };
        await trx.insertInto("order_shipments")
          .values(values)
          .onConflict((conflict) => conflict
            .columns(["order_id", "category"])
            .doUpdateSet({
              ...(requiresLocalDelivery(number.category)
                ? { local_delivery_number: number.localDeliveryNumber }
                : {}),
              ...(trackingMode === "overseas"
                ? { overseas_freight_number: number.overseasFreightNumber }
                : {}),
              source: "derived" as const,
            }))
          .execute();
      }
    } else if (parsed.shipmentNumbers?.length) {
      throw new UserFacingError("Delivery numbers are not recorded at this stage.");
    }

    if (order.current_status === "shipping_sg") {
      const state = await loadOrderShipmentState(trx, parsed.orderId);
      const numberError = validateShipmentNumbersForTransition(
        state.categories,
        state.shipments,
        "overseas",
      );
      if (numberError) throw new UserFacingError(numberError);
      const arrivalError = validateAllShipmentsArrived(
        state.categories,
        state.shipments,
      );
      if (arrivalError) throw new UserFacingError(arrivalError);
    }

    try {
      await trx.insertInto("order_status_events").values({
        order_id: parsed.orderId,
        status: next,
        note: next === "completed" && legacyOrder
          ? ["Confirmed remaining balance received in full.", parsed.note?.trim()].filter(Boolean).join("\n\n")
          : parsed.note?.trim() || (
          directOnlyLocalTransition
            ? "Not applicable — shipments sent directly"
            : null
        ),
        created_by: session.user.id,
      }).execute();
    } catch (error) {
      const guardMessage = next === "completed"
        ? completionGuardErrorMessage(error, session.profile.role)
        : null;
      if (guardMessage) throw new UserFacingError(guardMessage);
      throw error;
    }
    // When the manifest already shows every required shipment arrived (and an
    // installation is booked), one manual advance finishes the catch-up rather
    // than making the operator click through stale milestones.
    await reconcileFulfilmentStatus(trx, {
      orderId: parsed.orderId,
      createdBy: session.user.id,
    });
  });

  revalidatePath(`/orders/${parsed.orderId}`);
  revalidatePath("/orders");
}

// The invoice-workspace handoff: the linked invoice was matched against this
// order, and the operator explicitly confirms the recorded CRM deposit. No Zoho
// payment is created, linked or verified — the event note says exactly what
// happened. The remote invoice was read before this transaction; the same
// snapshot is re-verified under the order row lock inside it.
async function advanceInvoiceReviewedDeposit(
  parsed: z.infer<typeof advanceSchema>,
  userId: string,
) {
  if (
    parsed.expectedStatus !== "order_recorded" &&
    parsed.expectedStatus !== "quotation_sent"
  ) {
    throw new UserFacingError(
      "The recorded-deposit handoff is only available before the deposit stage.",
    );
  }
  if (!parsed.invoiceFingerprint) {
    throw new UserFacingError("The invoice review changed. Refresh first.");
  }
  const review = await prepareInvoiceDepositReview(
    parsed.orderId,
    parsed.invoiceFingerprint,
  );
  await db.transaction().execute(async (trx) => {
    const order = await trx
      .selectFrom("orders")
      .select(["current_status", "is_draft", "declined_at", "price_quoted_cents", "deposit_cents"])
      .where("id", "=", parsed.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new UserFacingError("Order not found");
    if (order.declined_at) {
      throw new UserFacingError("This quote is declined. An admin can un-decline it before it changes again.");
    }
    if (order.is_draft) {
      throw new UserFacingError(
        "Finish the consultation before advancing this order",
      );
    }
    if (order.current_status !== parsed.expectedStatus) {
      throw new UserFacingError("Order status already changed. Refresh and try again.");
    }
    if (order.deposit_cents <= 0 || order.deposit_cents > order.price_quoted_cents) {
      throw new UserFacingError(
        "A positive recorded deposit no greater than the order total is required before continuing to manufacturing.",
      );
    }
    await assertInvoiceDepositReview(review, trx);
    // The scoped recovery permit is what lets a matched invoice at Order
    // Recorded record its deposit without fabricating a quotation-sent event.
    // It lives only inside this transaction, scoped to this actor.
    if (order.current_status === "order_recorded") {
      await sql`insert into public.order_invoice_recovery_permits(order_id,transaction_id,actor_id) values(${parsed.orderId}::uuid,txid_current(),${userId}::uuid)`.execute(trx);
    }
    await trx.insertInto("order_status_events").values({
      order_id: parsed.orderId,
      status: "deposit_received",
      note: [
        "Confirmed the recorded CRM deposit after the linked invoice matched this order. No Zoho payment was created or verified.",
        parsed.note?.trim(),
      ].filter(Boolean).join("\n\n"),
      created_by: userId,
    }).execute();
    await sql`insert into public.order_payments(order_id,kind,amount_cents,received_on,source,state,reference,note,recorded_by) values(${parsed.orderId}::uuid,'deposit',${order.deposit_cents},${todayInSingapore()}::date,'crm_recorded','linked',${null},'Recorded deposit confirmed after the invoice matched',${userId}::uuid) on conflict do nothing`.execute(trx);
    if (order.current_status === "order_recorded") {
      await sql`delete from public.order_invoice_recovery_permits where order_id=${parsed.orderId}::uuid`.execute(trx);
    }
  });
}

// Server Action errors are redacted to a digest in production, so the advance
// dialog cannot catch a thrown message. This wrapper returns the deliberate
// user-facing message instead; anything unexpected is logged and genericised.
export async function advanceOrderStatusUi(input: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await advanceOrderStatus(input);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "The order status could not be updated. Refresh and try again.") };
  }
}

const noteSchema = z.object({
  orderId: z.string().uuid(),
  note: z.string().min(1, "Note required").max(2000),
});

export async function addStatusNote(input: unknown) {
  const session = await requireSession();
  const parsed = noteSchema.parse(input);

  await db.transaction().execute(async (trx) => {
    const order = await trx
      .selectFrom("orders")
      .select(["current_status", "consultant_id", "stage"])
      .where("id", "=", parsed.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new Error("Order not found");
    assertOrderVisible(session, order);

    const role = session.profile.role;
    const isOwner = order.consultant_id === session.user.id;
    if (!(role === "ops" || role === "admin" || (role === "consultant" && isOwner))) {
      throw new Error("Forbidden");
    }

    await trx.insertInto("order_status_events").values({
      order_id: parsed.orderId,
      status: order.current_status,
      note: parsed.note.trim(),
      created_by: session.user.id,
    }).execute();
  });

  revalidatePath(`/orders/${parsed.orderId}`);
}

const revertSchema = z.object({
  orderId: z.string().uuid(),
  expectedStatus: z.custom<FulfilmentStatus>(
    (value) =>
      typeof value === "string" &&
      STATUS_FLOW.includes(value as FulfilmentStatus),
    "Order status invalid",
  ),
  reason: z.string().min(1, "Reason required").max(2000),
});

type RevertOrderStatusResult = { ok: true } | { ok: false; error: string };

const HISTORICAL_REVERT_ERROR = "This job belongs to an earlier enquiry. Reverting it below Deposit Received would hide the quote from the active enquiry. Keep it as the historical order; if it must be reverted, ask for help carrying it into the active enquiry first.";

export async function revertOrderStatus(input: unknown): Promise<RevertOrderStatusResult> {
  const session = await requireRole(["admin"]);
  const parsed = revertSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the revert details." };
  const data = parsed.data;

  const result = await db.transaction().execute(async (trx): Promise<RevertOrderStatusResult> => {
    const order = await trx
      .selectFrom("orders")
      .select(["current_status", "declined_at", "lead_id", "lead_cycle"])
      .where("id", "=", data.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) return { ok: false, error: "Order not found" };
    // E-N3: a declined quote changes only through Un-decline.
    if (order.declined_at) return { ok: false, error: DECLINED_QUOTE_MESSAGE };
    if (order.current_status !== data.expectedStatus) {
      return { ok: false, error: "Order status already changed. Refresh and try again." };
    }
    if (order.current_status === "quotation_sent") {
      const quotation = await trx.selectFrom("order_quotations").select(["invoice_sync_state", "zoho_invoice_id"]).where("order_id", "=", data.orderId).where("superseded_at", "is", null).forUpdate().executeTakeFirst();
      if (quotation && (["pending", "uncertain"].includes(quotation.invoice_sync_state) || quotation.zoho_invoice_id)) {
        return { ok: false, error: "This order has a pending or created Zoho invoice and cannot be reverted from Quotation Sent" };
      }
      // The invoice ledger is authoritative for linked/pending/uncertain and
      // legacy-migrated invoice state — a claim in flight or an unresolved
      // legacy operation must also block the revert.
      const ledger = (await sql<{ invoice_id: string | null; invoice_state: string; claim_token: string | null; legacy_unresolved: boolean }>`
        select invoice_id, invoice_state, claim_token, legacy_unresolved
        from public.order_invoice_ledger where order_id = ${data.orderId}::uuid for update
      `.execute(trx)).rows[0];
      if (ledger && (ledger.invoice_id || ledger.invoice_state === "pending" || ledger.invoice_state === "uncertain" || ledger.claim_token || ledger.legacy_unresolved)) {
        return { ok: false, error: "This order has a pending or created Zoho invoice and cannot be reverted from Quotation Sent" };
      }
    }
    if (order.current_status === "deposit_received") {
      if (order.lead_id) {
        const lead = await trx
          .selectFrom("leads")
          .select("cycle")
          .where("id", "=", order.lead_id)
          .forUpdate()
          .executeTakeFirst();
        if (lead && order.lead_cycle !== lead.cycle) {
          return { ok: false, error: HISTORICAL_REVERT_ERROR };
        }
      }
      if (await loadIsLegacyOrder(trx, data.orderId)) {
        const quotation = await trx.selectFrom("order_quotations").select(["payment_sync_state", "zoho_payment_id"]).where("order_id", "=", data.orderId).where("superseded_at", "is", null).forUpdate().executeTakeFirst();
        if (quotation && (["pending", "uncertain"].includes(quotation.payment_sync_state) || quotation.zoho_payment_id)) {
          return { ok: false, error: "This order has a pending or recorded Zoho deposit payment and cannot be reverted from Deposit Received" };
        }
        const ledger = (await sql<{ payment_id: string | null; payment_state: string; claim_token: string | null; claim_kind: string | null; legacy_unresolved: boolean }>`
          select payment_id, payment_state, claim_token, claim_kind, legacy_unresolved
          from public.order_invoice_ledger where order_id = ${data.orderId}::uuid for update
        `.execute(trx)).rows[0];
        if (ledger && (ledger.payment_id || ledger.payment_state === "pending" || ledger.payment_state === "uncertain" || ledger.claim_token || ledger.legacy_unresolved)) {
          return { ok: false, error: "This order has a pending or recorded Zoho deposit payment and cannot be reverted from Deposit Received" };
        }
      } else {
        const ledger = (await sql<{ payment_id: string | null; payment_state: string; claim_token: string | null; claim_kind: string | null; legacy_unresolved: boolean }>`
          select payment_id, payment_state, claim_token, claim_kind, legacy_unresolved
          from public.order_invoice_ledger where order_id = ${data.orderId}::uuid for update
        `.execute(trx)).rows[0];
        if (ledger && (ledger.payment_state === "pending" || ledger.payment_state === "uncertain" || ledger.claim_token || ledger.legacy_unresolved)) {
          return { ok: false, error: "This order has a pending or recorded Zoho deposit payment and cannot be reverted from Deposit Received" };
        }
        if (ledger?.payment_id) {
          const depositRow = (await sql<{ voided_at: Date | string | null }>`
            select voided_at
            from public.order_payments
            where order_id = ${data.orderId}::uuid
              and kind = 'deposit'
              and zoho_payment_id = ${ledger.payment_id}
            order by created_at desc
            limit 1
          `.execute(trx)).rows[0];
          if (!depositRow || depositRow.voided_at !== null) {
            return { ok: false, error: "Reconcile the Zoho deposit before reverting." };
          }
        }
        const livePayment = (await sql<{ has_live_payment: boolean }>`
          select exists(
            select 1 from public.order_payments
            where order_id = ${data.orderId}::uuid
              and voided_at is null
              and state <> 'released'
          ) as has_live_payment
        `.execute(trx)).rows[0];
        if (livePayment?.has_live_payment) {
          return { ok: false, error: "Void the recorded payments before reverting below Deposit Received." };
        }
      }
    }

    const idx = STATUS_FLOW.indexOf(order.current_status);
    if (idx <= 0) return { ok: false, error: "Cannot revert further" };
    const prev = STATUS_FLOW[idx - 1];

    // Installation can be booked in advance from PO Ready onward.
    // Do not cross back into the measurement-review journey while that booking (or a
    // pending Calendar deletion) still exists, because the booking card would
    // no longer be visible there.
    if (order.current_status === "po_ready") {
      const arrangement = await trx
        .selectFrom("fulfilment_arrangements")
        .select(["id", "cancelled_at", "google_sync_state"])
        .where("order_id", "=", data.orderId)
        .executeTakeFirst();
      if (arrangement && !arrangement.cancelled_at) {
        return {
          ok: false,
          error: "This order still has an installation booking. Cancel it before reverting farther.",
        };
      }
      if (
        arrangement?.cancelled_at &&
        arrangement.google_sync_state !== "synced"
      ) {
        return {
          ok: false,
          error: "The cancelled installation is still pending Calendar removal. Retry Calendar sync before reverting farther.",
        };
      }
    }

    // The lead follows the job (Quotes again after a deposit revert) through
    // the database derive trigger; the app never writes the lead here.
    await trx.insertInto("order_status_events").values({
      order_id: data.orderId,
      status: prev,
      note: `[REVERTED] ${data.reason.trim()}`,
      created_by: session.user.id,
    }).execute();
    return { ok: true };
  });

  if (!result.ok) return result;
  revalidatePath(`/orders/${data.orderId}`);
  revalidatePath("/orders");
  revalidatePath("/leads");
  return { ok: true };
}
