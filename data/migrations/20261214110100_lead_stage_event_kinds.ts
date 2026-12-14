import { sql, type Kysely } from "kysely";

// Reopen and merge write evidence into the same stage-event ledger. The kind
// default keeps every old-code INSERT valid; repair-written rows are attributed
// by widening the existing source check rather than by a parallel table.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.lead_stage_events
      add column kind text not null default 'stage',
      add column note text
  `.execute(db);
  await sql`
    alter table public.lead_stage_events
      add constraint lead_stage_events_kind_check check (kind in ('stage', 'reopened', 'merged'))
  `.execute(db);
  await sql`
    alter table public.lead_stage_events
      drop constraint if exists lead_stage_events_source_check
  `.execute(db);
  await sql`
    alter table public.lead_stage_events
      add constraint lead_stage_events_source_check check (source in ('user', 'system', 'repair'))
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.lead_stage_events
      drop constraint if exists lead_stage_events_source_check
  `.execute(db);
  await sql`
    alter table public.lead_stage_events
      add constraint lead_stage_events_source_check check (source in ('user', 'system'))
  `.execute(db);
  await sql`
    alter table public.lead_stage_events
      drop constraint if exists lead_stage_events_kind_check,
      drop column if exists note,
      drop column if exists kind
  `.execute(db);
}
