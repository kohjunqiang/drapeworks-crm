import "server-only";

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

import { z } from "zod";

import { CLOSURE_REASONS, FUNNEL_STAGES } from "@/lib/leads/funnel-types";
import { LEAD_UNDO_TTL_MS } from "@/lib/validation/lead-batch";

const TOKEN_VERSION = "v1";
const KEY_DOMAIN = "drapeworks/lead-undo/key/v1";
const TOKEN_AAD = "drapeworks/lead-undo/token/v1";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const undoCalendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Enter a valid date");

const undoFieldsSchema = z.object({
  funnel_stage: z.enum(FUNNEL_STAGES).optional(),
  closure_reason: z.enum(CLOSURE_REASONS).nullable().optional(),
  next_action_date: undoCalendarDate.nullable().optional(),
  action_detail: z.string().max(2000).nullable().optional(),
  dismissed_recommendations: z.array(z.string()).optional(),
}).strict();

const payloadSchema = z.object({
  v: z.literal(1),
  actor_id: z.string().min(1).max(100),
  lead_id: z.string().uuid(),
  operation: z.string().min(1).max(120),
  fields: undoFieldsSchema,
  post_version: z.string().min(1).max(100),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
}).strict().refine(payload => payload.exp > payload.iat, "Undo token expiry must be after its issue time");

export type LeadUndoFields = z.infer<typeof undoFieldsSchema>;
export type LeadUndoTokenPayload = z.infer<typeof payloadSchema>;

export type SealLeadUndoTokenInput = {
  actor_id: string;
  lead_id: string;
  operation: string;
  fields: LeadUndoFields;
  post_version: string;
  now?: number;
  ttl_ms?: number;
};

export type OpenLeadUndoTokenResult =
  | { ok: true; payload: LeadUndoTokenPayload }
  | { ok: false; reason: "invalid" | "expired" };

let cachedKey: { secret: string; key: Buffer } | null = null;

function undoKey(): Buffer {
  const secret = process.env.DATABASE_URL;
  if (!secret) throw new Error("DATABASE_URL is required for lead undo tokens");
  if (cachedKey?.secret === secret) return cachedKey.key;
  const key = createHmac("sha256", secret).update(KEY_DOMAIN).digest();
  cachedKey = { secret, key };
  return key;
}

export function sealLeadUndoToken(input: SealLeadUndoTokenInput): string {
  const iat = input.now ?? Date.now();
  const payload = payloadSchema.parse({
    v: 1,
    actor_id: input.actor_id,
    lead_id: input.lead_id,
    operation: input.operation,
    fields: input.fields,
    post_version: input.post_version,
    iat,
    exp: iat + Math.min(input.ttl_ms ?? LEAD_UNDO_TTL_MS, LEAD_UNDO_TTL_MS),
  });
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", undoKey(), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(TOKEN_AAD, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [TOKEN_VERSION, nonce.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

function decodeTokenPart(text: string): Buffer | null {
  const bytes = Buffer.from(text, "base64url");
  return bytes.length && bytes.toString("base64url") === text ? bytes : null;
}

export function openLeadUndoToken(
  token: string,
  binding: { actor_id: string; lead_id: string; now?: number },
): OpenLeadUndoTokenResult {
  try {
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== TOKEN_VERSION) return { ok: false, reason: "invalid" };
    const [, nonceText, tagText, ciphertextText] = parts;
    const nonce = decodeTokenPart(nonceText);
    const tag = decodeTokenPart(tagText);
    const ciphertext = decodeTokenPart(ciphertextText);
    if (nonce?.length !== NONCE_BYTES || tag?.length !== TAG_BYTES || !ciphertext) return { ok: false, reason: "invalid" };
    const decipher = createDecipheriv("aes-256-gcm", undoKey(), nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(TOKEN_AAD, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = payloadSchema.safeParse(JSON.parse(plaintext));
    if (!parsed.success) return { ok: false, reason: "invalid" };
    const payload = parsed.data;
    if (payload.actor_id !== binding.actor_id || payload.lead_id !== binding.lead_id) {
      return { ok: false, reason: "invalid" };
    }
    if ((binding.now ?? Date.now()) >= payload.exp) return { ok: false, reason: "expired" };
    return { ok: true, payload };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
