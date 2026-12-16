"use server";

import "server-only";

import { sql } from "kysely";
import { revalidatePath } from "next/cache";

import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { installationBookingSettingsSchema } from "@/lib/fulfilment/installation-notice-validation";
import { lockSchedule, ready } from "@/lib/scheduling/capacity";
import { refreshShortages } from "@/lib/scheduling/tasks";

const SETTINGS_PATH = "/admin/installations/settings";

export type SaveInstallationBookingSettingsResult =
  | {
      ok: true;
      customerNoticeDays: number;
      version: number;
    }
  | {
      ok: false;
      code: "validation" | "forbidden" | "conflict" | "unavailable" | "error";
      error: string;
      currentCustomerNoticeDays?: number;
      currentVersion?: number;
    };

function unavailable(): SaveInstallationBookingSettingsResult {
  return {
    ok: false,
    code: "unavailable",
    error: "Installation booking settings are not available yet.",
  };
}

/** Save the global customer notice and refresh outstanding scheduling shortages. */
export async function saveInstallationBookingSettings(
  input: unknown,
): Promise<SaveInstallationBookingSettingsResult> {
  let session;
  try {
    session = await requireRole(["admin"]);
  } catch {
    return {
      ok: false,
      code: "forbidden",
      error: "Only admins can change installation booking settings.",
    };
  }

  const parsed = installationBookingSettingsSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: "validation",
      error:
        parsed.error.issues[0]?.message ??
        "Enter a whole number of calendar days from 0 to 365.",
    };
  }

  try {
    const result = await db.transaction().execute(async (trx): Promise<SaveInstallationBookingSettingsResult> => {
      await lockSchedule(trx);

      if (!(await ready(trx))) return unavailable();

      const updated = await trx
        .updateTable("installation_booking_settings")
        .set({
          customer_notice_days: parsed.data.customerNoticeDays,
          version: sql`version + 1`,
          updated_by: session.user.id,
        })
        .where("singleton", "=", true)
        .where("version", "=", parsed.data.expectedVersion)
        .returning(["customer_notice_days", "version"])
        .executeTakeFirst();

      if (!updated) {
        const current = await trx
          .selectFrom("installation_booking_settings")
          .select(["customer_notice_days", "version"])
          .where("singleton", "=", true)
          .executeTakeFirst();
        if (!current) return unavailable();
        return {
          ok: false,
          code: "conflict",
          error: "These installation booking settings changed elsewhere. Review the latest saved value, then save again if still needed.",
          currentCustomerNoticeDays: current.customer_notice_days,
          currentVersion: current.version,
        };
      }

      await refreshShortages(trx);
      return {
        ok: true,
        customerNoticeDays: updated.customer_notice_days,
        version: updated.version,
      };
    });

    if (result.ok) revalidatePath(SETTINGS_PATH);
    return result;
  } catch {
    return {
      ok: false,
      code: "error",
      error: "Could not save installation booking settings.",
    };
  }
}
