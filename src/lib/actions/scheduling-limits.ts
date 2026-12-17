"use server";

import "server-only";

import { sql } from "kysely";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { schedulingLimitsSchema } from "@/lib/fulfilment/installation-notice-validation";
import { lockSchedule, ready } from "@/lib/scheduling/capacity";
import { refreshShortages } from "@/lib/scheduling/tasks";

const SETTINGS_PATH = "/admin/installations/settings";

const schedulingLimitsRowSchema = z.object({
  shipping_days: z.number().int(),
  window_days: z.number().int(),
  afternoon_max_minutes: z.number().int(),
  buffer_minutes: z.number().int(),
  minimum_dates: z.number().int(),
  blind_minutes: z.number().int(),
  single_minutes: z.number().int(),
  double_minutes: z.number().int(),
  mesh_minutes: z.number().int(),
  track_only_minutes: z.number().int(),
  version: z.number().int(),
});

export type SchedulingLimits = {
  shippingDays: number;
  windowDays: number;
  afternoonMaxMinutes: number;
  bufferMinutes: number;
  minimumDates: number;
  blindMinutes: number;
  singleMinutes: number;
  doubleMinutes: number;
  meshMinutes: number;
  trackOnlyMinutes: number;
  version: number;
};

export type SaveSchedulingLimitsResult =
  | {
      ok: true;
      data: SchedulingLimits;
    }
  | {
      ok: false;
      code: "validation" | "forbidden" | "conflict" | "unavailable" | "error";
      error: string;
      current?: SchedulingLimits;
    };

function limitsFromRow(row: z.infer<typeof schedulingLimitsRowSchema>): SchedulingLimits {
  return {
    shippingDays: row.shipping_days,
    windowDays: row.window_days,
    afternoonMaxMinutes: row.afternoon_max_minutes,
    bufferMinutes: row.buffer_minutes,
    minimumDates: row.minimum_dates,
    blindMinutes: row.blind_minutes,
    singleMinutes: row.single_minutes,
    doubleMinutes: row.double_minutes,
    meshMinutes: row.mesh_minutes,
    trackOnlyMinutes: row.track_only_minutes,
    version: row.version,
  };
}

function unavailable(): SaveSchedulingLimitsResult {
  return {
    ok: false,
    code: "unavailable",
    error: "Installation scheduling settings are not available yet.",
  };
}

/**
 * Save the global scheduling limits. These values share the installation
 * booking settings singleton version with the customer notice setting so a
 * save in either panel makes the other panel's optimistic token stale.
 */
export async function saveSchedulingLimits(input: unknown): Promise<SaveSchedulingLimitsResult> {
  let session;
  try {
    session = await requireRole(["admin"]);
  } catch {
    return {
      ok: false,
      code: "forbidden",
      error: "Only admins can change installation scheduling limits.",
    };
  }

  const parsed = schedulingLimitsSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: "validation",
      error: parsed.error.issues[0]?.message ?? "Check the installation scheduling limits.",
    };
  }

  try {
    const result = await db.transaction().execute(async (trx): Promise<SaveSchedulingLimitsResult> => {
      await lockSchedule(trx);

      if (!(await ready(trx))) return unavailable();

      const currentRows = await sql`
        select shipping_days, window_days, afternoon_max_minutes, buffer_minutes, minimum_dates,
               blind_minutes, single_minutes, double_minutes, mesh_minutes, track_only_minutes, version
          from installation_booking_settings
         where singleton = true
         for update
      `.execute(trx);
      const currentRow = schedulingLimitsRowSchema.safeParse(currentRows.rows[0]);
      if (!currentRow.success) return unavailable();
      const current = limitsFromRow(currentRow.data);

      if (current.version !== parsed.data.expectedVersion) {
        return {
          ok: false,
          code: "conflict",
          error: "Installation booking settings changed elsewhere. Review the latest saved limits, then save again if still needed.",
          current,
        };
      }

      const updatedRows = await sql`
        update installation_booking_settings
           set shipping_days = ${parsed.data.shippingDays},
               window_days = ${parsed.data.windowDays},
               afternoon_max_minutes = ${parsed.data.afternoonMaxMinutes},
               buffer_minutes = ${parsed.data.bufferMinutes},
               minimum_dates = ${parsed.data.minimumDates},
               blind_minutes = ${parsed.data.blindMinutes},
               single_minutes = ${parsed.data.singleMinutes},
               double_minutes = ${parsed.data.doubleMinutes},
               mesh_minutes = ${parsed.data.meshMinutes},
               track_only_minutes = ${parsed.data.trackOnlyMinutes},
               version = version + 1,
               updated_by = ${session.user.id}
         where singleton = true
           and version = ${parsed.data.expectedVersion}
         returning shipping_days, window_days, afternoon_max_minutes, buffer_minutes, minimum_dates,
                   blind_minutes, single_minutes, double_minutes, mesh_minutes, track_only_minutes, version
      `.execute(trx);
      const updatedRow = schedulingLimitsRowSchema.safeParse(updatedRows.rows[0]);
      if (!updatedRow.success) {
        return {
          ok: false,
          code: "conflict",
          error: "Installation booking settings changed elsewhere. Review the latest saved limits, then save again if still needed.",
          current,
        };
      }

      await refreshShortages(trx);
      return { ok: true, data: limitsFromRow(updatedRow.data) };
    });

    if (result.ok) revalidatePath(SETTINGS_PATH);
    return result;
  } catch {
    return {
      ok: false,
      code: "error",
      error: "Could not save installation scheduling limits.",
    };
  }
}
