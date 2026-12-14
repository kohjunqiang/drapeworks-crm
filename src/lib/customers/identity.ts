import { sql, type Selectable, type Transaction, type UpdateObject } from "kysely";

import { liveLeadSql } from "../leads/live-lead";
import type { Customers, DB } from "../db/schema";
import { UserFacingError } from "../user-facing-error";
import { mobileChanged, mobileKey, normalizeTelegramChatId } from "./identity-key";

export type CustomerRow = Pick<
  Selectable<Customers>,
  | "id"
  | "name"
  | "mobile"
  | "mobile_key"
  | "telegram_chat_id"
  | "email"
  | "salutation"
  | "identity_suppressed"
  | "identity_note"
  | "merged_into_id"
  | "created_at"
  | "updated_at"
>;

export type IdentityCollision = {
  customerId: string;
  name: string;
  leadId: string | null;
  leadRef: string | null;
};

export type FindOrCreateCustomerResult = {
  customerId: string;
  matchedBy: "mobile" | "telegram" | null;
  savedName: string;
};

export type SetCustomerContactInput = {
  name?: string;
  mobile?: string | null;
  telegramChatId?: string | null;
  email?: string | null;
  salutation?: string | null;
};

export type SetCustomerContactResult =
  | {
      collision: null;
      customerId: string;
      changed: boolean;
      nameOrSalutationChanged: boolean;
      /** Which display fields this edit actually wrote (for lead mirrors). */
      wrote: { name: boolean; mobile: boolean };
    }
  | {
      collision: IdentityCollision;
      customerId?: never;
      changed: false;
      nameOrSalutationChanged: false;
    };

type Trx = Transaction<DB>;

/**
 * A readable identity refusal (customer merged/unavailable, concurrent save,
 * unreadable Telegram id, unique-key race). Order actions return these as
 * result objects instead of throwing them across the Server Action boundary.
 */
export class CustomerIdentityError extends UserFacingError {
  constructor(message: string) {
    super(message);
    this.name = "CustomerIdentityError";
  }
}

const IDENTITY_UNIQUE_CONSTRAINTS = new Set([
  "customers_mobile_key_unique_idx",
  "customers_telegram_chat_id_unique_idx",
]);

function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed ? trimmed : null;
}

function strictTelegram(raw: string | null | undefined): string | null {
  const value = blankToNull(raw);
  if (!value) return null;
  const normalized = normalizeTelegramChatId(value);
  if (!normalized) throw new CustomerIdentityError("Telegram chat ID must be numeric.");
  return normalized;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}

function isDeadlock(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "40P01";
}

function constraintName(error: unknown): string {
  return typeof error === "object" && error !== null && "constraint" in error && typeof error.constraint === "string"
    ? error.constraint
    : "";
}

/**
 * Serialize every writer that may create or move the same identity keys.
 * Keys are namespaced ('m:' mobile, 't:' Telegram), de-duplicated and sorted so
 * two writers always acquire them in the same order. Advisory locks are taken
 * BEFORE any customer row lock everywhere (find-or-create, contact edit, merge,
 * repair), which keeps the lock graph acyclic.
 */
export async function lockIdentityKeys(
  trx: Trx,
  input: {
    mobileKey?: string | null;
    telegramChatId?: string | null;
    mobileKeys?: (string | null | undefined)[];
    telegramChatIds?: (string | null | undefined)[];
  },
): Promise<void> {
  const mobiles = [input.mobileKey, ...(input.mobileKeys ?? [])];
  const telegrams = [input.telegramChatId, ...(input.telegramChatIds ?? [])];
  const keys = [...new Set([
    ...mobiles.filter((value): value is string => Boolean(value)).map((value) => `m:${value}`),
    ...telegrams.filter((value): value is string => Boolean(value)).map((value) => `t:${value}`),
  ])].sort();
  for (const key of keys) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
  }
}

/**
 * Translate the two database outcomes an identity write can legitimately hit
 * into operator-readable errors: a deadlock between two savers, and (once the
 * enforce migration exists) a unique-index race. The unique index is never the
 * user's error message.
 */
export function identityWriteError(error: unknown): unknown {
  if (isDeadlock(error)) {
    return new CustomerIdentityError("Someone else is saving this customer — try again.");
  }
  if (isUniqueViolation(error) && IDENTITY_UNIQUE_CONSTRAINTS.has(constraintName(error))) {
    return new CustomerIdentityError("Another customer already uses this mobile or Telegram chat. Reload and try again.");
  }
  return error;
}

const customerColumns = [
  "id",
  "name",
  "mobile",
  "mobile_key",
  "telegram_chat_id",
  "email",
  "salutation",
  "identity_suppressed",
  "identity_note",
  "merged_into_id",
  "created_at",
  "updated_at",
] as const;

/** Lock a customer that is still a live identity row. */
export async function lockLiveCustomer(trx: Trx, customerId: string): Promise<CustomerRow> {
  const customer = await trx
    .selectFrom("customers")
    .select(customerColumns)
    .where("id", "=", customerId)
    .forUpdate()
    .executeTakeFirst();
  if (!customer) throw new CustomerIdentityError("This customer is no longer available.");
  if (customer.merged_into_id) {
    throw new CustomerIdentityError("This customer has been merged. Open the surviving customer instead.");
  }
  return customer;
}

async function leadForCustomer(
  trx: Trx,
  customerId: string,
): Promise<{ leadId: string | null; leadRef: string | null }> {
  // Name the open lead first; a newer closed lead is not the one to open.
  const lead = await trx
    .selectFrom("leads")
    .select(["id", "lead_ref"])
    .where("customer_id", "=", customerId)
    .where(liveLeadSql())
    .orderBy(sql`case when lead_status in ('Active', 'Unresponsive') then 0 else 1 end`)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return { leadId: lead?.id ?? null, leadRef: lead?.lead_ref ?? null };
}

async function collisionFromCustomer(
  trx: Trx,
  customer: Pick<Selectable<Customers>, "id" | "name">,
): Promise<IdentityCollision> {
  const lead = await leadForCustomer(trx, customer.id);
  return { customerId: customer.id, name: customer.name, ...lead };
}

/** Find another live, unsuppressed customer owning either identity key. */
export async function findCollision(
  trx: Trx,
  input: { mobileKey?: string | null; telegramChatId?: string | null; excludeCustomerId?: string },
): Promise<IdentityCollision | null> {
  for (const [column, value] of [
    ["mobile_key", input.mobileKey ?? null],
    ["telegram_chat_id", input.telegramChatId ?? null],
  ] as const) {
    if (!value) continue;
    const customer = await trx
      .selectFrom("customers")
      .select(["id", "name"])
      .where(column, "=", value)
      .where("merged_into_id", "is", null)
      .where("identity_suppressed", "=", false)
      .$if(Boolean(input.excludeCustomerId), (query) => query.where("id", "!=", input.excludeCustomerId!))
      .orderBy("created_at", "asc")
      .limit(1)
      .executeTakeFirst();
    if (customer) return collisionFromCustomer(trx, customer);
  }
  return null;
}

async function identityOwnerExists(
  trx: Trx,
  column: "mobile_key" | "telegram_chat_id",
  value: string,
  excludeCustomerId: string,
): Promise<boolean> {
  const row = await trx
    .selectFrom("customers")
    .select("id")
    .where(column, "=", value)
    .where("id", "!=", excludeCustomerId)
    .where("merged_into_id", "is", null)
    .where("identity_suppressed", "=", false)
    .executeTakeFirst();
  return Boolean(row);
}

/**
 * The collision a mobile edit on `customerId` would create. None when the edit
 * keeps the same identity key (formatting only), has no key, or lands on the
 * key this customer already holds (a suppressed row sharing its key is not a
 * new claim). Takes the advisory lock for the new key before any lookup.
 */
export async function mobileEditCollision(
  trx: Trx,
  customerId: string,
  nextMobile: string | null | undefined,
  previousMobile: string | null | undefined,
): Promise<IdentityCollision | null> {
  if (nextMobile === undefined || !mobileChanged(nextMobile, previousMobile)) return null;
  const key = mobileKey(nextMobile);
  if (!key) return null;
  await lockIdentityKeys(trx, { mobileKey: key });
  const own = await trx.selectFrom("customers").select("mobile_key").where("id", "=", customerId).executeTakeFirst();
  if (own?.mobile_key === key) return null;
  return findCollision(trx, { mobileKey: key, excludeCustomerId: customerId });
}

/**
 * Recognise a customer by mobile key first, then Telegram chat. A match never
 * renames the customer; it only fills fields the matched row does not yet have
 * when no other live identity row owns them.
 */
export async function findOrCreateCustomer(
  trx: Trx,
  input: {
    name: string;
    mobile?: string | null;
    telegramChatId?: string | null;
    email?: string | null;
    salutation?: string | null;
    createdBy?: string | null;
  },
): Promise<FindOrCreateCustomerResult> {
  const mobile = blankToNull(input.mobile);
  const key = mobileKey(mobile);
  const telegram = strictTelegram(input.telegramChatId);
  await lockIdentityKeys(trx, { mobileKey: key, telegramChatId: telegram });

  const lookup = async (column: "mobile_key" | "telegram_chat_id", value: string) =>
    trx
      .selectFrom("customers")
      .select(customerColumns)
      .where(column, "=", value)
      .where("merged_into_id", "is", null)
      .where("identity_suppressed", "=", false)
      .orderBy("created_at", "asc")
      .limit(1)
      .forUpdate()
      .executeTakeFirst();

  let matched: CustomerRow | undefined;
  let matchedBy: "mobile" | "telegram" | null = null;
  if (key) {
    matched = await lookup("mobile_key", key);
    if (matched) matchedBy = "mobile";
  }
  if (!matched && telegram) {
    matched = await lookup("telegram_chat_id", telegram);
    if (matched) matchedBy = "telegram";
  }

  if (matched) {
    const patch: UpdateObject<DB, "customers"> = {};
    // mobile and mobile_key are filled together or not at all, so the stored
    // key always equals the key recomputed from the stored mobile.
    if (mobile && !matched.mobile && !matched.mobile_key
      && !(key && await identityOwnerExists(trx, "mobile_key", key, matched.id))) {
      patch.mobile = mobile;
      patch.mobile_key = key;
    }
    if (telegram && !matched.telegram_chat_id && !(await identityOwnerExists(trx, "telegram_chat_id", telegram, matched.id))) {
      patch.telegram_chat_id = telegram;
    }
    if (input.email && !matched.email) patch.email = blankToNull(input.email);
    if (input.salutation && !matched.salutation) patch.salutation = blankToNull(input.salutation);
    if (Object.keys(patch).length > 0) {
      try {
        await trx.updateTable("customers").set(patch).where("id", "=", matched.id).execute();
      } catch (error) {
        // The failed UPDATE aborted the transaction: map, never query, here.
        throw identityWriteError(error);
      }
    }
    return { customerId: matched.id, matchedBy, savedName: matched.name };
  }

  try {
    const inserted = await trx
      .insertInto("customers")
      .values({
        name: input.name.trim() || "Customer",
        mobile,
        mobile_key: key,
        telegram_chat_id: telegram,
        email: blankToNull(input.email),
        salutation: blankToNull(input.salutation),
        created_by: input.createdBy ?? null,
      })
      .returning(["id", "name"])
      .executeTakeFirstOrThrow();
    return { customerId: inserted.id, matchedBy: null, savedName: inserted.name };
  } catch (error) {
    // The failed INSERT aborted the transaction, so no lookup can run here:
    // map the unique-index race straight to a readable refusal.
    throw identityWriteError(error);
  }
}

/**
 * Explicit contact edit. Callers pass `base` when the submitted values came
 * from a lead form: a field that the user did not change on that form never
 * overwrites the customer merely because the lead mirror was stale.
 */
export async function setCustomerContact(
  trx: Trx,
  customerId: string,
  input: SetCustomerContactInput,
  options: { base?: SetCustomerContactInput } = {},
): Promise<SetCustomerContactResult> {
  const requestedMobile = input.mobile === undefined ? undefined : blankToNull(input.mobile);
  const requestedTelegram = input.telegramChatId === undefined ? undefined : strictTelegram(input.telegramChatId);
  const key = requestedMobile === undefined ? undefined : mobileKey(requestedMobile);
  // Advisory locks come before the row lock (see lockIdentityKeys). Lock both
  // the requested keys and the row's current keys, which the suppression check
  // below re-reads, so no advisory lock is ever taken under the row lock.
  const current = await trx.selectFrom("customers").select(["mobile_key", "telegram_chat_id"])
    .where("id", "=", customerId).executeTakeFirst();
  await lockIdentityKeys(trx, {
    mobileKeys: [key ?? null, current?.mobile_key],
    telegramChatIds: [requestedTelegram ?? null, current?.telegram_chat_id],
  });
  const customer = await lockLiveCustomer(trx, customerId);
  if (current && (customer.mobile_key !== current.mobile_key || customer.telegram_chat_id !== current.telegram_chat_id)) {
    throw new CustomerIdentityError("Someone else is saving this customer — try again.");
  }
  const base = options.base ?? {
    name: customer.name,
    mobile: customer.mobile,
    telegramChatId: customer.telegram_chat_id,
    email: customer.email,
    salutation: customer.salutation,
  };

  const differs = <K extends keyof SetCustomerContactInput>(
    field: K,
    next: SetCustomerContactInput[K],
    baseValue: SetCustomerContactInput[K],
  ) => next !== undefined && next !== baseValue;

  const willWriteName = differs("name", input.name?.trim(), base.name?.trim());
  // Formatting is not a change: same identity key means the same number.
  const willWriteMobile = requestedMobile !== undefined && mobileChanged(requestedMobile, base.mobile);
  const willWriteTelegram = differs(
    "telegramChatId",
    requestedTelegram,
    strictTelegram(base.telegramChatId),
  );
  const willWriteEmail = differs("email", input.email === undefined ? undefined : blankToNull(input.email), blankToNull(base.email));
  const willWriteSalutation = differs(
    "salutation",
    input.salutation === undefined ? undefined : blankToNull(input.salutation),
    blankToNull(base.salutation),
  );

  // A key this customer already holds is not a new claim: skip the lookup, or
  // a suppressed row would "collide" with the very holder it is kept apart from.
  const writtenMobileKey = willWriteMobile ? mobileKey(requestedMobile ?? null) : null;
  const nextMobileKey = writtenMobileKey !== customer.mobile_key ? writtenMobileKey : null;
  const writtenTelegram = willWriteTelegram ? requestedTelegram ?? null : null;
  const nextTelegram = writtenTelegram !== customer.telegram_chat_id ? writtenTelegram : null;
  const collision = await findCollision(trx, {
    mobileKey: nextMobileKey,
    telegramChatId: nextTelegram,
    excludeCustomerId: customerId,
  });
  if (collision) {
    return { collision, changed: false, nameOrSalutationChanged: false };
  }

  const patch: UpdateObject<DB, "customers"> = {};
  if (willWriteName && input.name?.trim() !== customer.name) patch.name = input.name!.trim();
  let finalMobileKey = customer.mobile_key;
  let finalTelegram = customer.telegram_chat_id;
  if (willWriteMobile && mobileChanged(requestedMobile, customer.mobile)) {
    finalMobileKey = mobileKey(requestedMobile ?? null);
    patch.mobile = requestedMobile ?? null;
    patch.mobile_key = finalMobileKey;
  }
  if (willWriteTelegram && requestedTelegram !== customer.telegram_chat_id) {
    finalTelegram = requestedTelegram ?? null;
    patch.telegram_chat_id = finalTelegram;
  }
  if (willWriteEmail && blankToNull(input.email) !== customer.email) patch.email = blankToNull(input.email);
  if (willWriteSalutation && blankToNull(input.salutation) !== customer.salutation) {
    patch.salutation = blankToNull(input.salutation);
  }

  // Suppression exists to keep colliding identities apart. Once neither of the
  // row's resulting keys collides with a live identity holder, the explicit
  // edit is proof that this row may hold identity again. A suppressed row whose
  // unchanged key still belongs to someone else stays suppressed (the edit of
  // its other fields still saves).
  if (customer.identity_suppressed) {
    // Both final keys were advisory-locked above (requested or current).
    const stillShared = await findCollision(trx, {
      mobileKey: finalMobileKey,
      telegramChatId: finalTelegram,
      excludeCustomerId: customerId,
    });
    if (!stillShared) {
      patch.identity_suppressed = false;
      patch.identity_note = null;
    }
  }

  const nameOrSalutationChanged = patch.name !== undefined || patch.salutation !== undefined;
  if (Object.keys(patch).length > 0) {
    // A savepoint keeps the transaction usable if the unique index (enforce
    // step) refuses the write, so the race can still be reported as a match.
    await sql`savepoint customer_contact_write`.execute(trx);
    try {
      await trx.updateTable("customers").set(patch).where("id", "=", customerId).execute();
      await sql`release savepoint customer_contact_write`.execute(trx);
    } catch (error) {
      await sql`rollback to savepoint customer_contact_write`.execute(trx);
      if (isUniqueViolation(error) && IDENTITY_UNIQUE_CONSTRAINTS.has(constraintName(error))) {
        const raced = await findCollision(trx, {
          mobileKey: nextMobileKey,
          telegramChatId: nextTelegram,
          excludeCustomerId: customerId,
        });
        if (raced) return { collision: raced, changed: false, nameOrSalutationChanged: false };
      }
      throw identityWriteError(error);
    }
  }

  return {
    collision: null,
    customerId,
    changed: Object.keys(patch).length > 0,
    nameOrSalutationChanged,
    wrote: { name: patch.name !== undefined, mobile: patch.mobile !== undefined },
  };
}
