import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";

// Phase 18 (E6): a merged-away lead is a closed cycle of its survivor, not a
// lead of its own. Every lead read — lists, queue, pipeline, search, batch,
// create-conflict lookup, calendar, reminders, customer page — uses this one
// predicate. Repair step 3 also archives losers, so old code hides them too.

/** `not is_archived and merged_into_lead_id is null` for the given alias. */
export function liveLeadSql(alias = "leads") {
  return sql<boolean>`(not ${sql.ref(`${alias}.is_archived`)} and ${sql.ref(`${alias}.merged_into_lead_id`)} is null)`;
}

/** Only the merge half: for readers that deliberately still show archived leads. */
export function unmergedLeadSql(alias = "leads") {
  return sql<boolean>`${sql.ref(`${alias}.merged_into_lead_id`)} is null`;
}

export function isLiveLead(lead: { is_archived: boolean; merged_into_lead_id: string | null }): boolean {
  return !lead.is_archived && lead.merged_into_lead_id === null;
}

/**
 * A merged loser's URL lands on its survivor: follows merged_into_lead_id
 * (bounded, in case of a chain) and returns the final lead id, or null.
 */
export async function survivorLeadId(executor: Kysely<DB> | Transaction<DB>, mergedIntoLeadId: string): Promise<string | null> {
  let id: string | null = mergedIntoLeadId;
  for (let hop = 0; id && hop < 10; hop += 1) {
    const row = await executor.selectFrom("leads").select(["id", "merged_into_lead_id"]).where("id", "=", id).executeTakeFirst();
    if (!row) return null;
    if (!row.merged_into_lead_id) return row.id;
    id = row.merged_into_lead_id;
  }
  return null;
}
