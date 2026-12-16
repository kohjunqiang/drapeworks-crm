"use server";

import { z } from "zod";

import { verifyPortal } from "@/lib/scheduling/auth";

const unlockSchema = z.object({
  token: z.uuid(),
  kind: z.enum(["customer", "crew"]),
  pin: z.string().regex(/^\d{4}$/),
}).strict();

export async function unlockPortal(input: unknown): Promise<
  { ok: true; data: string } | { ok: false; error: string }
> {
  const parsed = unlockSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Enter the last four digits of your mobile." };

  try {
    const { token, kind, pin } = parsed.data;
    if (await verifyPortal(token, kind, pin)) return { ok: true, data: "Unlocked" };
  } catch {
    return { ok: false, error: "We couldn’t open this link. Try again or contact the Drapeworks team." };
  }
  return { ok: false, error: "We couldn’t unlock this link with those digits. Check the number or contact the Drapeworks team." };
}
