import "server-only";

import {
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";

import type { Kysely } from "kysely";
import { cookies } from "next/headers";

import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { parsePhone } from "@/lib/phone";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_PATTERN = /^\d{4}$/;
const SESSION_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SALT_LENGTH = 16;

const SESSION_KEY_BYTES = 32;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const FAILED_ATTEMPT_LIMIT = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

const INVALID_SESSION_ERROR = "Invalid installation portal session";

type PortalKind = "crew" | "customer";

type InstallationLinkRow = {
  id: string;
  kind: string;
  crew_id: string;
  order_id: string | null;
  created_by: string;
  expires_at: Date;
  revoked_at: Date | null;
  failed_attempts: number;
  locked_until: Date | null;
};

function isUuid(value: string): boolean {
  return typeof value === "string" && value.length === 36 && UUID_PATTERN.test(value);
}

function isPortalKind(value: string): value is PortalKind {
  return value === "crew" || value === "customer";
}

function isPin(value: string): boolean {
  return typeof value === "string" && value.length === 4 && PIN_PATTERN.test(value);
}

function cookieName(token: string): string {
  return `drapeworks-installation-${token}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validDate(value: Date | string | null): Date | null {
  const date = value instanceof Date ? value : value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

function isFuture(value: Date | string | null, now: Date): boolean {
  const date = validDate(value);
  return date !== null && date.getTime() > now.getTime();
}

function isCurrentLink(
  link: InstallationLinkRow,
  tokenKind: PortalKind,
  now: Date,
): boolean {
  if (link.kind !== tokenKind) return false;
  if (tokenKind === "crew" && link.order_id !== null) return false;
  if (tokenKind === "customer" && link.order_id === null) return false;
  if (link.revoked_at !== null) return false;
  return isFuture(link.expires_at, now);
}

function timingSafeHexEqual(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(right) || right.length !== 64) return false;
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return (
    leftBuffer.length === rightBuffer.length &&
    leftBuffer.length > 0 &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function derivePinKey(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pin, salt, SCRYPT_KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function parsePinHash(encoded: string): { salt: Buffer; expected: Buffer } | null {
  const parts = encoded.split("$");
  if (
    parts.length !== 6 || parts[0] !== "scrypt" ||
    parts[1] !== String(SCRYPT_N) || parts[2] !== String(SCRYPT_R) ||
    parts[3] !== String(SCRYPT_P)
  ) return null;

  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (
    salt.length !== SALT_LENGTH || expected.length !== SCRYPT_KEY_LENGTH ||
    salt.toString("base64url") !== parts[4] || expected.toString("base64url") !== parts[5]
  ) {
    return null;
  }

  return { salt, expected };
}

async function verifyPinHash(pin: string, encoded: string): Promise<boolean> {
  const parsed = parsePinHash(encoded);
  if (!parsed) return false;

  try {
    const derived = await derivePinKey(pin, parsed.salt);
    return timingSafeEqual(derived, parsed.expected);
  } catch {
    return false;
  }
}

async function verifyCrewPin(pin: string, pinHashes: unknown): Promise<boolean> {
  if (!Array.isArray(pinHashes)) return false;

  let matched = false;
  for (const encoded of pinHashes) {
    if (typeof encoded === "string" && (await verifyPinHash(pin, encoded))) {
      matched = true;
    }
  }
  return matched;
}

function crewIdentityHash(pinHashes: unknown): string | null {
  if (!Array.isArray(pinHashes) || pinHashes.some((hash) => typeof hash !== "string")) {
    return null;
  }
  const canonical = [...pinHashes].sort().join("\0");
  return sha256(`drapeworks-installation-crew-v1\0${canonical}`);
}

function customerIdentityHash(mobileDigits: string): string | null {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  return createHmac("sha256", key)
    .update(`drapeworks-installation-customer-v1\0${mobileDigits}`)
    .digest("hex");
}

async function currentCustomerMobileDigits(
  trx: Kysely<DB>,
  orderId: string,
): Promise<string | null> {
  const row = await trx
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select("customers.mobile")
    .where("orders.id", "=", orderId)
    .where("orders.stage", "=", "order")
    .executeTakeFirst();

  const phone = row?.mobile && parsePhone(row.mobile);
  if (!phone || phone.nationalNumber.length < 4) return null;
  return phone.canonical.split(" ext. ", 1)[0].slice(1);
}

async function customerIdentityForOrder(
  trx: Kysely<DB>,
  orderId: string | null,
): Promise<string | null> {
  if (!orderId || !isUuid(orderId)) return null;
  const mobileDigits = await currentCustomerMobileDigits(trx, orderId);
  return mobileDigits ? customerIdentityHash(mobileDigits) : null;
}

async function identityForLink(
  trx: Kysely<DB>,
  kind: PortalKind,
  orderId: string | null,
  pinHashes: unknown,
): Promise<string | null> {
  if (kind === "crew") return crewIdentityHash(pinHashes);
  return customerIdentityForOrder(trx, orderId);
}

async function recordFailedAttempt(
  trx: Kysely<DB>,
  link: InstallationLinkRow,
  now: Date,
): Promise<void> {
  const failedAttempts = (link.locked_until === null ? link.failed_attempts : 0) + 1;
  const lockedUntil =
    failedAttempts >= FAILED_ATTEMPT_LIMIT
      ? new Date(now.getTime() + LOCK_DURATION_MS)
      : null;

  await trx
    .updateTable("installation_links")
    .set({ failed_attempts: failedAttempts, locked_until: lockedUntil })
    .where("id", "=", link.id)
    .execute();
}

async function clearFailedAttempts(
  trx: Kysely<DB>,
  linkId: string,
): Promise<void> {
  await trx
    .updateTable("installation_links")
    .set({ failed_attempts: 0, locked_until: null })
    .where("id", "=", linkId)
    .execute();
}

async function fetchCrew(trx: Kysely<DB>, crewId: string) {
  return trx
    .selectFrom("installation_crews")
    .select(["id", "active", "pin_hashes"])
    .where("id", "=", crewId)
    .executeTakeFirst();
}

async function fetchLinkForUpdate(
  trx: Kysely<DB>,
  token: string,
): Promise<InstallationLinkRow | undefined> {
  return trx
    .selectFrom("installation_links")
    .select([
      "id",
      "kind",
      "crew_id",
      "order_id",
      "created_by",
      "expires_at",
      "revoked_at",
      "failed_attempts",
      "locked_until",
    ])
    .where("token", "=", token)
    .forUpdate()
    .executeTakeFirst();
}

function invalidSession(): never {
  throw new Error(INVALID_SESSION_ERROR);
}

/** Hash a four-digit installer PIN with a random salt and Node's scrypt KDF. */
export async function hashPin(pin: string): Promise<string> {
  if (!isPin(pin)) throw new Error("PIN must be exactly four digits");

  const salt = randomBytes(SALT_LENGTH);
  const derived = await derivePinKey(pin, salt);

  return [
    "scrypt",
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

/**
 * Verify a portal PIN and, only on success, create the portal session cookie.
 * Returns false for every credential or portal state failure rather than
 * disclosing which part failed.
 */
export async function verifyPortal(
  token: string,
  kind: "crew" | "customer",
  pin: string,
): Promise<boolean> {
  if (!isUuid(token) || !isPortalKind(kind) || !isPin(pin)) return false;
  const canonicalToken = token.toLowerCase();

  const verified = await db.transaction().execute(async (trx) => {
    const link = await fetchLinkForUpdate(trx, canonicalToken);
    const now = new Date();
    if (!link || !isCurrentLink(link, kind, now)) return null;
    if (isFuture(link.locked_until, now)) return null;

    const crew = await fetchCrew(trx, link.crew_id);
    if (!crew?.active) return null;

    let credentialValid: boolean;
    let identityHash: string | null;
    if (kind === "crew") {
      credentialValid = await verifyCrewPin(pin, crew.pin_hashes);
      identityHash = crewIdentityHash(crew.pin_hashes);
    } else {
      const mobileDigits = link.order_id
        ? await currentCustomerMobileDigits(trx, link.order_id)
        : null;
      credentialValid = mobileDigits !== null &&
        timingSafeEqual(Buffer.from(mobileDigits.slice(-4)), Buffer.from(pin));
      identityHash = mobileDigits ? customerIdentityHash(mobileDigits) : null;
    }

    if (!credentialValid) {
      await recordFailedAttempt(trx, link, now);
      return null;
    }

    if (!identityHash) return null;

    const authenticatedAt = new Date();
    const linkExpiry = validDate(link.expires_at);
    if (!linkExpiry || linkExpiry <= authenticatedAt) return null;
    const expiresAt = new Date(Math.min(
      authenticatedAt.getTime() + SESSION_TTL_MS,
      linkExpiry.getTime(),
    ));
    await clearFailedAttempts(trx, link.id);

    const sessionKey = randomBytes(SESSION_KEY_BYTES).toString("base64url");
    await trx
      .insertInto("installation_sessions")
      .values({
        link_id: link.id,
        secret_hash: sha256(sessionKey),
        identity_hash: identityHash,
        expires_at: expiresAt,
      })
      .execute();

    return { sessionKey, expiresAt };
  });

  if (!verified) return false;

  const cookieStore = await cookies();
  cookieStore.set(cookieName(canonicalToken), verified.sessionKey, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: verified.expiresAt,
  });
  return true;
}

/**
 * Resolve the current portal session inside the caller's transaction. The
 * credential identity is re-read and compared on every call so PIN rotation,
 * mobile-number correction, revocation, expiry, or crew deactivation closes
 * existing sessions without needing a hard delete.
 */
export async function requirePortal(
  trx: Kysely<DB>,
  token: string,
  kind: "crew" | "customer",
): Promise<{ id: string; crewId: string; orderId: string | null; createdBy: string }> {
  if (!isUuid(token) || !isPortalKind(kind)) invalidSession();
  const canonicalToken = token.toLowerCase();

  const cookieStore = await cookies();
  const sessionKey = cookieStore.get(cookieName(canonicalToken))?.value;
  if (!sessionKey || sessionKey.length !== 43 || !SESSION_KEY_PATTERN.test(sessionKey)) invalidSession();

  const now = new Date();
  const session = await trx
    .selectFrom("installation_sessions")
    .innerJoin("installation_links", "installation_links.id", "installation_sessions.link_id")
    .select([
      "installation_sessions.id as session_id",
      "installation_sessions.expires_at as session_expires_at",
      "installation_sessions.identity_hash",
      "installation_links.id",
      "installation_links.token",
      "installation_links.kind",
      "installation_links.crew_id",
      "installation_links.order_id",
      "installation_links.created_by",
      "installation_links.expires_at",
      "installation_links.revoked_at",
    ])
    .where("installation_sessions.secret_hash", "=", sha256(sessionKey))
    .where("installation_links.token", "=", canonicalToken)
    .where("installation_links.kind", "=", kind)
    .executeTakeFirst();

  if (!session) invalidSession();
  if (session.token !== canonicalToken) invalidSession();
  if (!isFuture(session.session_expires_at, now)) invalidSession();
  if (
    !isCurrentLink(
      {
        id: session.id,
        kind: session.kind,
        crew_id: session.crew_id,
        order_id: session.order_id,
        created_by: session.created_by,
        expires_at: session.expires_at,
        revoked_at: session.revoked_at,
        failed_attempts: 0,
        locked_until: null,
      },
      kind,
      now,
    )
  ) {
    invalidSession();
  }

  const crew = await fetchCrew(trx, session.crew_id);
  if (!crew?.active) invalidSession();

  const identityHash = await identityForLink(
    trx,
    kind,
    session.order_id,
    crew.pin_hashes,
  );
  if (!identityHash || !timingSafeHexEqual(identityHash, session.identity_hash)) {
    invalidSession();
  }

  return {
    id: session.id,
    crewId: session.crew_id,
    orderId: session.order_id,
    createdBy: session.created_by,
  };
}
