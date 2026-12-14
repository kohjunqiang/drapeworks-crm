import "dotenv/config";

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import type { DB } from "../src/lib/db/schema";
import { deriveLeadStatus } from "../src/lib/leads/funnel-engine";

type RollupRow = {
  id: string;
  unanswered_followups: number;
  last_contact_at: Date | null;
  last_customer_response_at: Date | null;
  last_message_by: string | null;
  expected_unanswered: number;
  expected_last_contact_at: Date | null;
  expected_last_customer_response_at: Date | null;
  expected_last_message_by: string | null;
};

async function main() {
  const flag = process.argv.indexOf("--db-url");
  const connectionString = flag >= 0 ? process.argv[flag + 1] : process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set (or pass --db-url)");
  const db = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new Pool({
        connectionString,
        ssl: /localhost|127\.0\.0\.1/.test(connectionString) ? false : { rejectUnauthorized: false },
        max: 1,
      }),
    }),
  });
  try {
    const leads = await db.selectFrom("leads")
      .select(["id", "funnel_stage", "lead_status", "unanswered_followups"])
      .execute();
    const drift = leads.filter((lead) => deriveLeadStatus(lead.funnel_stage, lead.unanswered_followups) !== lead.lead_status);
    if (drift.length) throw new Error(`${drift.length} lead statuses disagree with TypeScript`);

    // Independent cycle-aware recomputation of every interaction rollup. Null
    // child cycles count as current only during the expand window; baselines
    // likewise apply only to their own cycle (with null tolerated pre-enforce).
    const rollups = (await sql<RollupRow>`
      with base as (
        select
          l.id, l.cycle, l.unanswered_followups, l.last_contact_at, l.last_customer_response_at, l.last_message_by,
          b.as_of, b.unanswered_followups as baseline_followups,
          b.last_contact_at as baseline_contact_at,
          b.last_customer_response_at as baseline_response_at,
          b.last_message_by as baseline_message_by,
          (select max(i.occurred_at) from public.lead_interactions i
            where i.lead_id = l.id and i.direction = 'Inbound'
              and (i.cycle is null or i.cycle = l.cycle)
              and i.occurred_at > coalesce(b.as_of, '-infinity'::timestamptz)) as response_at,
          (select i.occurred_at from public.lead_interactions i
            where i.lead_id = l.id and i.direction is not null
              and (i.cycle is null or i.cycle = l.cycle)
              and i.occurred_at > coalesce(b.as_of, '-infinity'::timestamptz)
            order by i.occurred_at desc, i.created_at desc, i.id desc limit 1) as contact_at,
          (select i.direction from public.lead_interactions i
            where i.lead_id = l.id and i.direction is not null
              and (i.cycle is null or i.cycle = l.cycle)
              and i.occurred_at > coalesce(b.as_of, '-infinity'::timestamptz)
            order by i.occurred_at desc, i.created_at desc, i.id desc limit 1) as contact_direction
        from public.leads l
        left join public.lead_import_baselines b
          on b.lead_id = l.id and (b.cycle is null or b.cycle = l.cycle)
      ), counted as (
        select base.*,
          (select count(*)::int from public.lead_interactions f
            where f.lead_id = base.id and f.direction = 'Outbound' and f.interaction_type = 'Follow-Up'
              and (f.cycle is null or f.cycle = base.cycle)
              and f.occurred_at > greatest(
                coalesce(base.as_of, '-infinity'::timestamptz),
                coalesce(base.response_at, '-infinity'::timestamptz)
              )) as followups
        from base
      )
      select
        id, unanswered_followups, last_contact_at, last_customer_response_at, last_message_by,
        followups + case when response_at is null then coalesce(baseline_followups, 0) else 0 end as expected_unanswered,
        coalesce(contact_at, baseline_contact_at) as expected_last_contact_at,
        coalesce(response_at, baseline_response_at) as expected_last_customer_response_at,
        coalesce(contact_direction, baseline_message_by) as expected_last_message_by
      from counted
    `.execute(db)).rows;

    const sameTime = (a: Date | null, b: Date | null) =>
      (a ? a.getTime() : null) === (b ? b.getTime() : null);
    const rollupDrift = rollups.filter((row) =>
      row.unanswered_followups !== row.expected_unanswered
      || !sameTime(row.last_contact_at, row.expected_last_contact_at)
      || !sameTime(row.last_customer_response_at, row.expected_last_customer_response_at)
      || row.last_message_by !== row.expected_last_message_by);
    if (rollupDrift.length) {
      throw new Error(`${rollupDrift.length} leads have interaction rollups that disagree with current-cycle recomputation`);
    }

    const counters = await db.selectFrom("leads")
      .select(["unanswered_followups", sql<number>`count(*)::int`.as("count")])
      .groupBy("unanswered_followups")
      .orderBy("unanswered_followups")
      .execute();
    if (leads.length === 244 && counters.map((row) => `${row.unanswered_followups}:${row.count}`).join(",") !== "0:116,1:11,2:117") {
      throw new Error("Migrated follow-up distribution is incorrect");
    }
    console.log(`Verified ${leads.length} lead statuses and cycle-aware interaction rollups. Counters: ${counters.map((row) => `${row.unanswered_followups}:${row.count}`).join(", ")}`);
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
