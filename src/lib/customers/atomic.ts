// A Server Action that returns a refusal from inside db.transaction() would
// COMMIT whatever the transaction already wrote (a confirmed Link merge, a
// find-or-create fill). abortWith() throws instead, so Kysely rolls the whole
// transaction back, and runAtomic() turns the throw back into the result value
// the action returns. Keep this module free of server-only imports so scripts
// and integration tests can use it.

import { identityWriteError } from "./identity";
import { UserFacingError } from "../user-facing-error";

export class AbortTransaction<T> extends Error {
  constructor(readonly result: T) {
    super("transaction aborted with a result");
    this.name = "AbortTransaction";
  }
}

export function abortWith<T>(result: T): never {
  throw new AbortTransaction(result);
}

export async function runAtomic<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AbortTransaction) return error.result as T;
    throw error;
  }
}

/**
 * runAtomic plus the readable-error contract of identity writes: deadlocks,
 * unique-index races and UserFacingErrors come back as `{ ok: false, error }`
 * (production redacts thrown Server Action errors); anything else rethrows.
 */
export async function runAtomicAction<T>(
  run: () => Promise<T>,
): Promise<T | { ok: false; error: string }> {
  try {
    return await runAtomic(run);
  } catch (error) {
    const mapped = identityWriteError(error);
    if (mapped instanceof UserFacingError) return { ok: false, error: mapped.message };
    throw error;
  }
}
