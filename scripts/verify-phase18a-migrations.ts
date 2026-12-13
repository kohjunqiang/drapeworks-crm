import "dotenv/config";

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import { up as customerIdentityColumns } from "../data/migrations/20261214090000_customer_identity_columns";
import { up as customerMerges } from "../data/migrations/20261214090100_customer_merges";
import { up as customerMergesRls } from "../data/migrations/20261214090200_customer_merges_rls";
import { up as customerFkDeferrable } from "../data/migrations/20261214090300_order_lead_customer_fk_deferrable";
import { up as repairActorLockedOrders } from "../data/migrations/20261214090400_customer_repair_actor_locked_orders";

const CUSTOMER_A = "00000000-0000-4000-8000-00000018a101";
const CUSTOMER_B = "00000000-0000-4000-8000-00000018a102";
const LEAD = "00000000-0000-4000-8000-00000018a201";
const ORDER = "00000000-0000-4000-8000-00000018a301";
const UNLOCKED_LEAD = "00000000-0000-4000-8000-00000018a202";
const UNLOCKED_ORDER = "00000000-0000-4000-8000-00000018a302";

async function expectFailure(db: Kysely<unknown>, label: string, run: () => Promise<unknown>, savepoint: string) {
  await sql`savepoint ${sql.raw(savepoint)}`.execute(db);
  try {
    await run();
  } catch (error) {
    await sql`rollback to savepoint ${sql.raw(savepoint)}`.execute(db);
    console.log(`ok — ${label} rejected: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return;
  }
  throw new Error(`Expected ${label} to be rejected, but it succeeded`);
}

async function main() {
  const flag = process.argv.indexOf("--db-url");
  const connectionString = flag >= 0 ? process.argv[flag + 1] : process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set (or pass --db-url)");
  const local = /^postgres(?:ql)?:\/\/(?:[^@/]+@)?(?:localhost|127\.0\.0\.1)(?::|\/)/.test(connectionString);
  const pooled = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString, max: 1, ssl: local ? false : { rejectUnauthorized: false } }),
    }),
  });

  // One reserved connection for the whole begin … rollback, so no statement
  // can run outside the verification transaction.
  try {
   await pooled.connection().execute(async (db) => {
  await sql`begin`.execute(db);
  try {
    await sql`set local lock_timeout = '2s'`.execute(db);

    const expanded = await sql<{ present: boolean }>`
      select exists (
        select 1 from pg_attribute
        where attrelid = 'public.customers'::regclass and attname = 'mobile_key' and not attisdropped
      ) as present
    `.execute(db);
    if (!expanded.rows[0]?.present) {
      for (const migration of [
        customerIdentityColumns,
        customerMerges,
        customerMergesRls,
        customerFkDeferrable,
        repairActorLockedOrders,
      ]) await migration(db);
      console.log("ok — 18A expand migrations applied inside the rollback-only transaction");
    } else {
      console.log("ok — 18A expand schema already present");
    }

    // Use existing staff profiles rather than creating auth users: profile
    // role changes are guarded by a trigger (and must never be touched here).
    const admin = (await sql<{ id: string }>`
      select id from public.profiles where role = 'admin' and is_active order by created_at limit 1
    `.execute(db)).rows[0];
    if (!admin) throw new Error("No active admin profile to act as the verification actor");
    const consultant = (await sql<{ id: string }>`
      select id from public.profiles where role in ('consultant','admin') and is_active
      order by (role = 'consultant') desc, created_at limit 1
    `.execute(db)).rows[0];
    const ADMIN = admin.id;
    const CONSULTANT = consultant.id;
    await sql`
      insert into public.customers(id,name,mobile,mobile_key) values
        (${CUSTOMER_A},'Verify Customer A','81230001','81230001'),
        (${CUSTOMER_B},'Verify Customer B','81230002','81230002')
      on conflict (id) do nothing
    `.execute(db);
    await sql`
      insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,current_status,price_quoted_cents,deposit_cents)
      values (${ORDER},'VERIFY-18A-001',2099,1,${CUSTOMER_A},${CONSULTANT},'po_ready',10000,0)
      on conflict (id) do nothing
    `.execute(db);

    await expectFailure(db, "customer_id on a locked order with no actor", async () => {
      await sql`update public.orders set customer_id=${CUSTOMER_B} where id=${ORDER}`.execute(db);
    }, "sp_no_actor");

    await sql`select set_config('app.customer_repair_actor', ${CONSULTANT}, true)`.execute(db);
    await sql`update public.orders set customer_id=${CUSTOMER_B} where id=${ORDER}`.execute(db);
    console.log("ok — customer repair actor may change customer_id on a locked order");

    await expectFailure(db, "non-customer manufacturing edit under the customer repair actor", async () => {
      await sql`update public.orders set development='Forbidden edit' where id=${ORDER}`.execute(db);
    }, "sp_repair_other_column");

    await sql`select set_config('app.customer_repair_actor', '', true)`.execute(db);
    await sql`select set_config('app.admin_payment_actor', ${ADMIN}, true)`.execute(db);
    await sql`update public.orders set price_quoted_cents=12000, deposit_cents=2000 where id=${ORDER}`.execute(db);
    console.log("ok — admin payment branch still permits price and deposit");
    await sql`select set_config('app.admin_payment_actor', '', true)`.execute(db);

    await sql`
      insert into public.leads(id,lead_ref,contact_channel,name,mobile,lead_status,customer_id,owner_id)
      values (${LEAD},'VERIFY-18A-L001','Other','Verify Customer A','81230001','Active',${CUSTOMER_B},${CONSULTANT})
      on conflict (id) do nothing
    `.execute(db);
    await sql`select set_config('app.lead_link_actor', ${CONSULTANT}, true)`.execute(db);
    await sql`update public.orders set lead_id=${LEAD} where id=${ORDER}`.execute(db);
    console.log("ok — lead-link branch still permits linking a locked order");
    await sql`select set_config('app.lead_link_actor', '', true)`.execute(db);

    // The order and lead now both point at CUSTOMER_B. Move them together to
    // CUSTOMER_A under the deferrable composite key, then prove an intermediate
    // mismatch is still caught when constraints become immediate.
    await sql`select set_config('app.customer_repair_actor', ${CONSULTANT}, true)`.execute(db);
    await sql`set constraints public.orders_lead_customer_id_fkey deferred`.execute(db);
    await sql`update public.orders set customer_id=${CUSTOMER_A} where id=${ORDER}`.execute(db);
    await sql`update public.leads set customer_id=${CUSTOMER_A} where id=${LEAD}`.execute(db);
    await sql`set constraints public.orders_lead_customer_id_fkey immediate`.execute(db);
    console.log("ok — matched lead/order customer moves pass the deferred composite key");

    await expectFailure(db, "lead/order customer mismatch at set constraints immediate", async () => {
      await sql`set constraints public.orders_lead_customer_id_fkey deferred`.execute(db);
      await sql`update public.orders set customer_id=${CUSTOMER_B} where id=${ORDER}`.execute(db);
      await sql`set constraints public.orders_lead_customer_id_fkey immediate`.execute(db);
    }, "sp_deferred_mismatch");

    // A lead that sourced an order may be archived, never deleted (no hard
    // deletes). The composite key is NO ACTION now (RESTRICT cannot be
    // deferred), so orders_lead_id_fkey ON DELETE RESTRICT carries the refusal:
    // both for a locked order and for an unlocked one.
    await sql`select set_config('app.customer_repair_actor', '', true)`.execute(db);
    await sql`set constraints public.orders_lead_customer_id_fkey immediate`.execute(db);
    await expectFailure(db, "deleting a lead whose order is locked", async () => {
      await sql`delete from public.leads where id=${LEAD}`.execute(db);
    }, "sp_delete_lead_locked");
    // An unlocked order on its own lead: before 18A the composite RESTRICT
    // refused this delete; now orders_lead_id_fkey ON DELETE RESTRICT must.
    await sql`
      insert into public.leads(id,lead_ref,contact_channel,name,mobile,lead_status,customer_id,owner_id)
      values (${UNLOCKED_LEAD},'VERIFY-18A-L002','Other','Verify Customer A','81230001','Active',${CUSTOMER_A},${CONSULTANT})
    `.execute(db);
    await sql`
      insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,current_status,price_quoted_cents,deposit_cents)
      values (${UNLOCKED_ORDER},'VERIFY-18A-002',2099,2,${CUSTOMER_A},${CONSULTANT},${UNLOCKED_LEAD},'order_recorded',10000,0)
    `.execute(db);
    const unlocked = await sql<{ locked: boolean }>`select public.order_is_locked(${UNLOCKED_ORDER}::uuid) as locked`.execute(db);
    if (unlocked.rows[0]?.locked !== false) throw new Error("Verifier setup: expected the second order to be unlocked");
    await expectFailure(db, "deleting a lead whose order is unlocked", async () => {
      await sql`delete from public.leads where id=${UNLOCKED_LEAD}`.execute(db);
    }, "sp_delete_lead_unlocked");
    const stillLinked = await sql<{ lead_id: string | null }>`select lead_id from public.orders where id=${UNLOCKED_ORDER}`.execute(db);
    if (stillLinked.rows[0]?.lead_id !== UNLOCKED_LEAD) throw new Error("The refused delete must leave the order linked to its lead");
    console.log("ok — the refused delete left the order linked to its lead");

    console.log("All Phase 18A migration gates passed; rolling back verification transaction.");
  } finally {
    await sql`rollback`.execute(db);
  }
   });
  } finally {
    await pooled.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
