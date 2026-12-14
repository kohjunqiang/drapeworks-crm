"use server";

import "server-only";

import { revalidatePath } from "next/cache";

import { requireRole } from "@/lib/auth/require-role";
import { syncAppointment } from "@/lib/calendar/sync";
import { executeConfirmedCustomerLink } from "@/lib/customers/confirm-link";
import { describeCollision } from "@/lib/customers/collision";
import { findCollision, identityWriteError, lockIdentityKeys, setCustomerContact } from "@/lib/customers/identity";
import { abortWith, runAtomic } from "@/lib/customers/atomic";
import { mobileKey, normalizeTelegramChatId } from "@/lib/customers/identity-key";
import { executeMerge, planMerge, resetCustomerRepairContext, type MergePlan } from "@/lib/customers/merge";
import { db } from "@/lib/db/kysely";
import { actionErrorMessage } from "@/lib/user-facing-error";
import { customerContactSchema, customerMergeSchema } from "@/lib/validation/customer";
import { queueZohoSalutationSync, syncZohoSalutation } from "@/lib/zoho/salutation-sync";
import type { CustomerCollisionInfo } from "@/lib/customers/collision-types";

export type CustomerCollisionResult = CustomerCollisionInfo;

export type CustomerActionResult =
  | { ok: true; customerId: string; merged?: boolean }
  | { ok: false; error: string; collision?: CustomerCollisionResult };

function actorRole(session: { profile: { role: string } }): "consultant" | "admin" {
  return session.profile.role === "admin" ? "admin" : "consultant";
}

async function syncAppointmentsPostCommit(ids: string[]): Promise<void> {
  for (const id of [...new Set(ids)]) {
    await syncAppointment(id);
  }
}

export async function updateCustomerContact(input: unknown): Promise<CustomerActionResult> {
  const session = await requireRole(["consultant", "admin"]);
  // A bad value (e.g. a non-numeric Telegram chat ID) is a readable refusal,
  // never a thrown (and in production redacted) validation error.
  const validated = customerContactSchema.safeParse(input);
  if (!validated.success) {
    return { ok: false, error: validated.error.issues[0]?.message ?? "Check the customer details and try again." };
  }
  const parsed = validated.data;
  const role = actorRole(session);
  let zohoCustomerId: string | null = null;
  let appointmentIds: string[] = [];
  try {
    // Every refusal aborts the transaction (abortWith) so a confirmed Link
    // merge never commits without the contact edit it was confirmed for.
    const result = await runAtomic(() => db.transaction().execute(async (trx): Promise<CustomerActionResult> => {
      // Read without a row lock: a Link merge locks orders → appointments →
      // leads → customers itself, and setCustomerContact locks the row below.
      const original = await trx.selectFrom("customers")
        .select(["id", "name", "mobile", "mobile_key", "telegram_chat_id", "email", "salutation", "merged_into_id", "updated_at"])
        .where("id", "=", parsed.customer_id).executeTakeFirst();
      if (!original) return abortWith({ ok: false as const, error: "This customer is no longer available." });
      if (original.merged_into_id) {
        return abortWith({ ok: false as const, error: "This customer has been merged. Open the surviving customer instead." });
      }
      const stale = original.updated_at.getTime() !== parsed.expected_updated_at.getTime();
      let effectiveCustomerId = original.id;
      let merged = false;

      const nextKey = mobileKey(parsed.mobile ?? null);
      const nextTelegram = normalizeTelegramChatId(parsed.telegram_chat_id);
      await lockIdentityKeys(trx, { mobileKey: nextKey, telegramChatId: nextTelegram });
      if (parsed.link_customer_id) {
        const collision = await findCollision(trx, {
          mobileKey: nextKey !== original.mobile_key ? nextKey : null,
          telegramChatId: nextTelegram !== original.telegram_chat_id ? nextTelegram : null,
          excludeCustomerId: original.id,
        });
        if (!collision || collision.customerId !== parsed.link_customer_id) {
          return abortWith({ ok: false as const, error: "This customer match changed. Reload and try again." });
        }
        // The optimistic token is deliberately checked before the first merge write.
        if (stale) return abortWith({ ok: false as const, error: "This customer changed since you opened it. Reload and try again." });
        const linked = await executeConfirmedCustomerLink(trx, {
          currentCustomerId: original.id,
          targetCustomerId: parsed.link_customer_id,
          actorId: session.user.id,
          actorRole: role,
        });
        if (!linked.ok) return abortWith({ ok: false as const, error: linked.error });
        effectiveCustomerId = linked.survivorId;
        appointmentIds = linked.appointmentIds;
        merged = true;
      } else if (stale) {
        return abortWith({ ok: false as const, error: "This customer changed since you opened it. Reload and try again." });
      }

      const contact = await setCustomerContact(trx, effectiveCustomerId, {
        name: parsed.name,
        mobile: parsed.mobile ?? null,
        telegramChatId: parsed.telegram_chat_id,
        email: parsed.email ?? null,
        salutation: parsed.salutation,
      }, {
        base: {
          name: original.name,
          mobile: original.mobile,
          telegramChatId: original.telegram_chat_id ?? undefined,
          email: original.email,
          salutation: original.salutation ?? undefined,
        },
      });
      if (contact.collision) {
        return abortWith(await describeCollision(trx, effectiveCustomerId, contact.collision, role));
      }

      // Lead name/mobile remain display mirrors in 18A. Only the customer page
      // writes them across the customer's unarchived leads; lead editors never
      // reach sideways into sibling leads. Mirror only the fields this edit
      // actually wrote, with the (survivor's) stored values — never the raw
      // submission, and never a field the user left alone.
      if (contact.wrote.name || contact.wrote.mobile) {
        const stored = await trx.selectFrom("customers").select(["name", "mobile"])
          .where("id", "=", effectiveCustomerId).executeTakeFirstOrThrow();
        await trx.updateTable("leads").set({
          ...(contact.wrote.name ? { name: stored.name } : {}),
          ...(contact.wrote.mobile ? { mobile: stored.mobile } : {}),
          updated_at: new Date(),
        }).where("customer_id", "=", effectiveCustomerId).where("is_archived", "=", false).execute();
      }

      if (contact.nameOrSalutationChanged) {
        await queueZohoSalutationSync(trx, effectiveCustomerId, parsed.salutation ?? null);
        zohoCustomerId = effectiveCustomerId;
      }
      const scheduled = await trx.selectFrom("appointments").select("id")
        .where("customer_id", "=", effectiveCustomerId).where("status", "=", "scheduled").execute();
      appointmentIds.push(...scheduled.map((row) => row.id));
      return { ok: true, customerId: effectiveCustomerId, merged };
    }));
    if (result.ok) {
      revalidatePath("/customers");
      revalidatePath(`/customers/${result.customerId}`);
      revalidatePath("/leads");
      revalidatePath("/queue");
      if (zohoCustomerId) await syncZohoSalutation(zohoCustomerId);
      await syncAppointmentsPostCommit(appointmentIds);
    }
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(identityWriteError(error), "Could not save this customer. Please try again.") };
  }
}

export type CustomerMergePreview =
  | { ok: true; plan: Omit<MergePlan, "fingerprint"> & { fingerprint: string } }
  | { ok: false; error: string };

export async function previewCustomerMerge(input: unknown): Promise<CustomerMergePreview> {
  await requireRole(["consultant", "admin"]);
  const parsed = customerMergeSchema.parse(input);
  try {
    const plan = await db.transaction().execute(async (trx) => planMerge(trx, parsed.aId, parsed.bId));
    return { ok: true, plan };
  } catch (error) {
    return { ok: false, error: actionErrorMessage(error, "Could not preview this merge.") };
  }
}

export async function mergeCustomers(input: unknown): Promise<CustomerActionResult> {
  const session = await requireRole(["admin"]);
  const parsed = customerMergeSchema.parse(input);
  let appointmentIds: string[] = [];
  try {
    const result = await db.transaction().execute(async (trx): Promise<CustomerActionResult> => {
      const plan = await planMerge(trx, parsed.aId, parsed.bId);
      if (plan.refusal) return { ok: false, error: plan.refusal };
      // The admin confirmed a specific preview; anything that moved since
      // (a new job, lead, appointment or Zoho link) needs a fresh preview.
      if (parsed.fingerprint && parsed.fingerprint !== plan.fingerprint) {
        return { ok: false, error: "These customers changed since the preview. Preview the merge again." };
      }
      if (parsed.survivorLeadId && !plan.enquiries.some((enquiry) => enquiry.leadId === parsed.survivorLeadId)) {
        return { ok: false, error: "These customers changed since the preview. Preview the merge again." };
      }
      const merged = await executeMerge(trx, plan, session.user.id, "admin", { survivorLeadId: parsed.survivorLeadId ?? null });
      await resetCustomerRepairContext(trx);
      appointmentIds = merged.scheduledAppointmentIds;
      return { ok: true, customerId: merged.survivorId, merged: true };
    });
    if (result.ok) {
      revalidatePath("/customers");
      revalidatePath(`/customers/${result.customerId}`);
      revalidatePath("/leads");
      revalidatePath("/orders");
      await syncAppointmentsPostCommit(appointmentIds);
    }
    return result;
  } catch (error) {
    return { ok: false, error: actionErrorMessage(identityWriteError(error), "Could not merge these customers.") };
  }
}
