import { sql, type Kysely } from "kysely";

// Phase 18A expands customer identity beyond a required mobile. The key columns
// are deliberately additive and unfilled here: repair step 1 owns the backfill
// so the placeholder-number rules live in one TypeScript module.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.customers
      alter column mobile drop not null,
      add column mobile_key text check (mobile_key is null or mobile_key ~ '^[0-9]{8}$'),
      add column telegram_chat_id text,
      add column identity_suppressed boolean not null default false,
      add column identity_note text,
      add column merged_into_id uuid references public.customers(id) on delete restrict check (merged_into_id <> id),
      add column merged_at timestamptz,
      add column merged_by uuid references public.profiles(id),
      add constraint customers_merged_pair_check check ((merged_into_id is null) = (merged_at is null))
  `.execute(db);

  await sql`
    create index customers_mobile_key_lookup_idx
      on public.customers (mobile_key)
      where merged_into_id is null and not identity_suppressed
  `.execute(db);
  await sql`
    create index customers_telegram_chat_lookup_idx
      on public.customers (telegram_chat_id)
      where merged_into_id is null and not identity_suppressed
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists public.customers_telegram_chat_lookup_idx`.execute(db);
  await sql`drop index if exists public.customers_mobile_key_lookup_idx`.execute(db);
  await sql`
    alter table public.customers
      drop constraint if exists customers_merged_pair_check,
      drop column if exists merged_by,
      drop column if exists merged_at,
      drop column if exists merged_into_id,
      drop column if exists identity_note,
      drop column if exists identity_suppressed,
      drop column if exists telegram_chat_id,
      drop column if exists mobile_key
  `.execute(db);
  // customers.mobile intentionally stays nullable on rollback. Reinstating
  // NOT NULL is a data decision once Telegram-only customers may exist.
}
