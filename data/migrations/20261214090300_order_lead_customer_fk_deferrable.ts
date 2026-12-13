import { sql, type Kysely } from "kysely";

// Customer merge repoints orders and leads inside one transaction. The
// composite order/lead customer key must be deferrable so those intermediate
// states can exist while staying checked at commit.
//
// A RESTRICT key cannot be deferred, so the composite key becomes NO ACTION.
// Its RESTRICT used to be what refused deleting a lead that sourced an order;
// under NO ACTION the single-column orders_lead_id_fkey (ON DELETE SET NULL)
// would detach the order first and the delete would succeed. A lead that
// sourced an order is business evidence (no hard deletes), so that key
// becomes ON DELETE RESTRICT and the database keeps refusing the delete.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.orders drop constraint orders_lead_id_fkey
  `.execute(db);
  await sql`
    alter table public.orders
      add constraint orders_lead_id_fkey
      foreign key (lead_id) references public.leads (id)
      on delete restrict
  `.execute(db);
  await sql`
    alter table public.orders drop constraint orders_lead_customer_id_fkey
  `.execute(db);
  await sql`
    alter table public.orders
      add constraint orders_lead_customer_id_fkey
      foreign key (lead_id, customer_id)
      references public.leads (id, customer_id)
      on update no action on delete no action
      deferrable initially immediate
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.orders drop constraint orders_lead_customer_id_fkey
  `.execute(db);
  await sql`
    alter table public.orders
      add constraint orders_lead_customer_id_fkey
      foreign key (lead_id, customer_id)
      references public.leads (id, customer_id)
      on update restrict on delete restrict
  `.execute(db);
  // Verbatim from 20260901101000_order_lead_link: references("leads.id").onDelete("set null").
  await sql`
    alter table public.orders drop constraint orders_lead_id_fkey
  `.execute(db);
  await sql`
    alter table public.orders
      add constraint orders_lead_id_fkey
      foreign key (lead_id) references public.leads (id)
      on delete set null
  `.execute(db);
}
