-- Reverts scripts/phase18a-enforce.sql on the disposable local cluster.
alter table public.leads alter column customer_id drop not null;
drop index if exists public.customers_telegram_chat_id_unique_idx;
drop index if exists public.customers_mobile_key_unique_idx;
