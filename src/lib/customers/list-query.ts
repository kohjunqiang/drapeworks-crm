import { sql } from "kysely";

export function customerJobCountSql() {
  return sql<string>`(select count(*) from public.orders o where o.customer_id = c.id and not o.is_draft)`;
}
