import "server-only";

import type { Kysely, Transaction } from "kysely";

import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { leadValueCents, loadCurrentQuotesByLead, loadQuoteValidDaysDefault } from "./current-quotes";
import { calculatePipelineValues } from "./financial-values";
import { liveLeadSql } from "./live-lead";

type Executor = Kysely<DB> | Transaction<DB>;

export async function loadTeamPipeline(executor: Executor = db) {
  const rows = await executor.selectFrom("leads")
    .select(["id", "funnel_stage", "lead_status", "estimated_value_cents"])
    .where(liveLeadSql())
    .where("lead_status", "=", "Active")
    .execute();
  const validDays = await loadQuoteValidDaysDefault(executor);
  const quotesByLead = await loadCurrentQuotesByLead(executor, rows.map(row => row.id), validDays);
  return calculatePipelineValues(rows.map(row => ({
    funnel_stage: row.funnel_stage,
    lead_status: row.lead_status,
    value_cents: leadValueCents(quotesByLead.get(row.id) ?? [], row.estimated_value_cents),
  })));
}
