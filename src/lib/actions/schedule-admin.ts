"use server";

import "server-only";

import { sql, type Kysely } from "kysely";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { hashPin } from "@/lib/scheduling/auth";
import { DEFAULT_CREW, getOffer, lockSchedule, ready } from "@/lib/scheduling/capacity";
import { installationPortalUrl, portalTargetLinks } from "@/lib/scheduling/desk";

const linkShape = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("crew"), rotate: z.boolean().optional() }),
  z.strictObject({
    kind: z.literal("customer"),
    orderId: z.uuid(),
    rotate: z.boolean().optional(),
    existingOnly: z.literal(true).optional(),
  }),
]).refine((input) => input.kind !== "customer" || !input.existingOnly || !input.rotate);
const revokeShape = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("crew") }),
  z.strictObject({ kind: z.literal("customer"), orderId: z.uuid() }),
]);
const resolveShape = z.strictObject({ taskId: z.uuid() });
const pinsShape = z.strictObject({
  pins: z.array(z.string().regex(/^\d{4}$/)).length(2)
    .refine(([first, second]) => first !== second),
});

const DAY_MS = 86_400_000;
const LINK_DAYS = { crew: 365, customer: 180 } as const;
const MISSING_SCHEMA = "Installation scheduling is unavailable.";
const SITE_NOT_CONFIGURED = "The installation portal site URL is not configured.";

type Target = z.infer<typeof revokeShape>;
type Result<T> = { ok: true; data: T } | { ok: false; error: string };

class ScheduleActionError extends Error {}

function failure(error: unknown, fallback: string): Result<never> {
  return { ok: false, error: error instanceof ScheduleActionError ? error.message : fallback };
}

function refreshDesk(orderId?: string): void {
  revalidatePath("/installations");
  if (orderId) {
    revalidatePath(`/installations/${orderId}`);
    revalidatePath(`/orders/${orderId}`);
  } else {
    revalidatePath("/installations/crew");
  }
}

async function lockSchedulingWrite(trx: Kysely<DB>) {
  await lockSchedule(trx);
  if (!(await ready(trx))) throw new ScheduleActionError(MISSING_SCHEMA);
}

async function linkTarget(trx: Kysely<DB>, target: Target) {
  if (target.kind === "crew") return { kind: "crew", crewId: DEFAULT_CREW } as const;
  const order = await trx.selectFrom("orders").select("id")
    .where("id", "=", target.orderId)
    .where("stage", "=", "order")
    .forUpdate()
    .executeTakeFirst();
  if (!order) throw new ScheduleActionError("Order not found.");
  return { kind: "customer", orderId: order.id } as const;
}

export async function issueLink(input: unknown): Promise<Result<{ url: string }>> {
  const session = await requireRole(["admin", "ops"]);
  const parsed = linkShape.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the installation link details and try again." };

  try {
    const url = await db.transaction().execute(async (trx) => {
      await lockSchedulingWrite(trx);
      const target = await linkTarget(trx, parsed.data);
      const existing = await portalTargetLinks(trx, target)
        .select(["id", "token", "expires_at", "crew_id"])
        .forUpdate()
        .executeTakeFirst();
      const current = existing && existing.expires_at > new Date() && !parsed.data.rotate
        ? existing
        : null;
      if (parsed.data.kind === "customer" && parsed.data.existingOnly && !current) {
        throw new ScheduleActionError("This booking link is no longer active. Refresh the page to continue.");
      }
      if (target.kind === "customer") {
        const offer = await getOffer(trx, target.orderId, current?.crew_id ?? DEFAULT_CREW);
        if (offer.booking) throw new ScheduleActionError("This order already has an installation booking.");
        const openDates = new Set(offer.slots.map((slot) => slot.date)).size;
        if (openDates < offer.minimumDates) {
          throw new ScheduleActionError(
            `At least ${offer.minimumDates} distinct installation dates must be open before sharing a booking link.`,
          );
        }
      }
      if (current) {
        const url = installationPortalUrl(target.kind, current.token);
        if (!url) throw new ScheduleActionError(SITE_NOT_CONFIGURED);
        return url;
      }
      if (target.kind === "crew") {
        const crew = await trx.selectFrom("installation_crews")
          .select("pin_hashes")
          .where("id", "=", DEFAULT_CREW)
          .where("active", "=", true)
          .executeTakeFirst();
        if (crew?.pin_hashes.length !== 2) {
          throw new ScheduleActionError("Set two crew access PINs before creating the crew link.");
        }
      }
      if (existing) {
        await trx.updateTable("installation_links")
          .set({ revoked_at: sql`now()` })
          .where("id", "=", existing.id)
          .execute();
      }
      const link = await trx.insertInto("installation_links")
        .values({
          kind: target.kind,
          crew_id: DEFAULT_CREW,
          order_id: target.kind === "customer" ? target.orderId : null,
          created_by: session.user.id,
          expires_at: new Date(Date.now() + LINK_DAYS[target.kind] * DAY_MS),
        })
        .returning("token")
        .executeTakeFirstOrThrow();
      const url = installationPortalUrl(target.kind, link.token);
      if (!url) throw new ScheduleActionError(SITE_NOT_CONFIGURED);
      return url;
    });
    refreshDesk(parsed.data.kind === "customer" ? parsed.data.orderId : undefined);
    return { ok: true, data: { url } };
  } catch (error) {
    return failure(error, "Could not create the installation link. Try again.");
  }
}

export async function revokeLink(input: unknown): Promise<Result<string>> {
  await requireRole(["admin", "ops"]);
  const parsed = revokeShape.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the installation link details and try again." };
  try {
    await db.transaction().execute(async (trx) => {
      await lockSchedulingWrite(trx);
      const target = await linkTarget(trx, parsed.data);
      const linkIds = portalTargetLinks(trx, target).select("id");
      await trx.updateTable("installation_links")
        .set({ revoked_at: sql`now()` })
        .where("id", "in", linkIds)
        .execute();
    });
    refreshDesk(parsed.data.kind === "customer" ? parsed.data.orderId : undefined);
    return { ok: true, data: "Link revoked." };
  } catch (error) {
    return failure(error, "Could not revoke the installation link. Try again.");
  }
}

export async function resolveTask(input: unknown): Promise<Result<string>> {
  const session = await requireRole(["admin", "ops"]);
  const parsed = resolveShape.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the follow-up details and try again." };
  try {
    const task = await db.transaction().execute(async (trx) => {
      await lockSchedulingWrite(trx);
      const task = await trx.selectFrom("installation_tasks as t")
        .innerJoin("orders as o", "o.id", "t.order_id")
        .select(["t.order_id", "t.resolved_at"])
        .where("t.id", "=", parsed.data.taskId)
        .where("o.stage", "=", "order")
        .executeTakeFirst();
      if (!task) {
        throw new ScheduleActionError("This follow-up changed. Refresh the list and review the current request.");
      }
      if (!task.resolved_at) {
        await trx.updateTable("installation_tasks")
          .set({ resolved_at: sql`now()`, resolved_by: session.user.id })
          .where("id", "=", parsed.data.taskId)
          .where("resolved_at", "is", null)
          .execute();
      }
      return task;
    });
    refreshDesk(task.order_id);
    return { ok: true, data: "Follow-up resolved." };
  } catch (error) {
    return failure(error, "Could not resolve the installation follow-up. Try again.");
  }
}

export async function saveCrewPins(input: unknown): Promise<Result<string>> {
  await requireRole(["admin"]);
  const parsed = pinsShape.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Use two different four-digit crew PINs." };
  try {
    const hashes = await Promise.all(parsed.data.pins.map(hashPin));
    await db.transaction().execute(async (trx) => {
      await lockSchedulingWrite(trx);
      await trx.updateTable("installation_crews")
        .set({ pin_hashes: hashes })
        .where("id", "=", DEFAULT_CREW)
        .where("active", "=", true)
        .returning("id")
        .executeTakeFirstOrThrow();
      // Crew sessions are tied to the active hash set, so the existing URL
      // stays usable with the new PINs while prior sessions expire immediately.
      await trx.updateTable("installation_links")
        .set({ failed_attempts: 0, locked_until: null })
        .where("crew_id", "=", DEFAULT_CREW)
        .where("kind", "=", "crew")
        .where("revoked_at", "is", null)
        .execute();
    });
    refreshDesk();
    return { ok: true, data: "Crew PINs saved." };
  } catch (error) {
    return failure(error, "Could not save crew PINs. Try again.");
  }
}
