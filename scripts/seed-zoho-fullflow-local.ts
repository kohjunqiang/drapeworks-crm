// scripts/seed-zoho-fullflow-local.ts
//
// Synthetic fixture for the FULL Zoho journey on the disposable local app
// started by scripts/start-zoho-fullflow-local.mjs (port 3006, build dir
// .next-fullflow). Runs AFTER setup-priority-local.ts and seed-local-admin.ts —
// the tester profile ...0099 must already be admin.
//
// Unlike seed-local-invoice-journey.ts this seeds the START of the pipeline:
//   * customer with NO customer_zoho_links row — the journey exercises the
//     real createAndConfirmZohoCustomer contact POST, then writeCustomerZohoLink
//   * order at order_recorded (S$4730.00 / S$2365.00 deposit), no quotations,
//     no order_invoice_ledger row — the journey writes them through the real
//     saveQuotation / claim / invoice / payment paths
//   * lead, room + measured window, curtain manufacture allowance (deposit
//     handoff + manufacturing confirm have somewhere real to land)
//   * zoho_connections row for "local-fixture" with locally-encrypted dummy
//     tokens — decrypted by getZohoAccessContext against the fixture key
//
// The dev server answers all Zoho traffic through the STATEFUL fake provider
// (scripts/fake-zoho-provider.mjs), so every create/update/send/PDF/payment
// lands in memory there — zero live calls, zero credentials.
//
// Hard guard: only 127.0.0.1:55439, database postgres or
// drapeworks_priority_local. Idempotent via stable ids.
//
//   node --import tsx scripts/seed-zoho-fullflow-local.ts \
//     postgresql://jason@127.0.0.1:55439/drapeworks_priority_local

import { createCipheriv, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

const fixture = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures", "invoice-journey-fixture.json"),
    "utf8",
  ),
) as {
  environment: string;
  apiDomain: string;
  accountsServer: string;
  organizationId: string;
  organizationName: string;
  aad: string;
  tokenEncryptionKeyBase64: string;
};

const OWNER_ID = "00000000-0000-4000-8000-000000000099";
const ORDER_ID = "00000000-0000-4000-8000-0000000000f5";
const CUSTOMER_ID = "00000000-0000-4000-8000-0000000000c5";
const LEAD_ID = "00000000-0000-4000-8000-0000000000c6";
const ROOM_ID = "00000000-0000-4000-8000-0000000000f6";
const WINDOW_ID = "00000000-0000-4000-8000-0000000000f7";
const SNAPSHOT_PATH = "/private/tmp/drapeworks-zoho-fullflow-backup.json";
const CONNECTION_ID = "00000000-0000-4000-8000-0000000000f8";

// Every scope the journey's writes touch — claims check requested_scopes.
const ZOHO_SCOPES = [
  "ZohoBooks.settings.READ",
  "ZohoBooks.contacts.READ",
  "ZohoBooks.contacts.CREATE",
  "ZohoBooks.contacts.UPDATE",
  "ZohoBooks.estimates.READ",
  "ZohoBooks.estimates.CREATE",
  "ZohoBooks.estimates.UPDATE",
  "ZohoBooks.invoices.READ",
  "ZohoBooks.invoices.CREATE",
  "ZohoBooks.invoices.UPDATE",
  "ZohoBooks.customerpayments.READ",
  "ZohoBooks.customerpayments.CREATE",
];

// Mirrors src/lib/zoho/crypto.ts encryptZohoToken — "server-only" cannot be
// imported under tsx. Fixture key is a constant, never a real credential.
function encryptToken(
  value: string,
  key: Buffer,
  aad: string,
): { ciphertext: string; nonce: string; tag: string } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function guardedUrl(): string {
  const raw = process.argv[2] ?? process.env.DATABASE_URL ?? "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Pass the local cluster URL as argv[2] or DATABASE_URL");
  }
  const ok =
    (url.protocol === "postgresql:" || url.protocol === "postgres:") &&
    url.hostname === "127.0.0.1" &&
    url.port === "55439" &&
    url.pathname === "/drapeworks_priority_local";
  if (!ok) {
    throw new Error(
      "Refusing to run: target must be 127.0.0.1:55439, database postgres or drapeworks_priority_local.",
    );
  }
  return raw;
}

async function main() {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: guardedUrl(), max: 1, ssl: false }),
    }),
  });
  try {
    const owner = await sql<{ id: string; email: string }>`
      select id, email from public.profiles where id = ${OWNER_ID}::uuid
    `.execute(db);
    if (owner.rows.length === 0) {
      throw new Error(
        "profiles row for the seeded tester is missing — run setup-priority-local.ts and seed-local-admin.ts first",
      );
    }

    if (!owner.rows[0].email.endsWith("@example.test")) throw new Error("Refusing role changes for a non-synthetic owner");
    if (process.argv.includes("--reset-financial")) {
      if (process.argv.includes("--reset") || process.argv.includes("--cleanup")) throw new Error("Choose only one fixture operation");
      await db.transaction().execute(async trx => {
        const owned = (await sql<{id:string}>`select id from public.orders where id=${ORDER_ID}::uuid and customer_id=${CUSTOMER_ID}::uuid and consultant_id=${OWNER_ID}::uuid and general_notes='QA full-flow fixture' for update`.execute(trx)).rows[0];
        if (!owned) throw new Error("Owned synthetic order missing; refusing financial reset");
        // Only this disposable order's downstream journey is reset. Its contact,
        // sent quotation, source items, and all other orders remain unchanged.
        await sql`update public.orders set current_status='quotation_sent' where id=${ORDER_ID}::uuid`.execute(trx);
        await sql`delete from public.order_status_events where order_id=${ORDER_ID}::uuid and status::text not in ('order_recorded','quotation_sent')`.execute(trx);
        await sql`delete from public.manufacture_pos where order_id=${ORDER_ID}::uuid`.execute(trx);
        await sql`delete from public.manufacture_measurements where order_id=${ORDER_ID}::uuid`.execute(trx);
        await sql`delete from public.order_invoice_audit where order_id=${ORDER_ID}::uuid`.execute(trx);
        await sql`delete from public.order_invoice_ledger where order_id=${ORDER_ID}::uuid`.execute(trx);
      });
      console.log("Owned synthetic financial journey reset; contact and quotation preserved");
      return;
    }
    const reset = process.argv.includes("--reset");
    const cleanup = process.argv.includes("--cleanup");
    const profiles = (await sql<{id:string;role:string;is_presales_owner:boolean;is_active:boolean}>`select id, role, is_presales_owner, is_active from public.profiles where id=${OWNER_ID}::uuid or is_presales_owner`.execute(db)).rows;
    const connection = (await sql<Record<string,unknown>>`select * from public.zoho_connections where environment=${fixture.environment}`.execute(db)).rows[0] ?? null;
    if (!cleanup && !existsSync(SNAPSHOT_PATH)) writeFileSync(SNAPSHOT_PATH, JSON.stringify({ database: guardedUrl(), profiles, connection }), { mode: 0o600 });
    const snapshot = existsSync(SNAPSHOT_PATH) ? JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) : null;
    if (snapshot && snapshot.database !== guardedUrl()) throw new Error("Fixture backup belongs to a different local URL");
    if (cleanup && !snapshot) throw new Error("No fixture backup exists; refusing partial cleanup");
    await db.transaction().execute(async trx => {
      const existing = (await sql<{general_notes:string;customer_id:string}>`select general_notes, customer_id from public.orders where id=${ORDER_ID}::uuid`.execute(trx)).rows[0];
      if (existing && (existing.general_notes !== "QA full-flow fixture" || existing.customer_id !== CUSTOMER_ID)) throw new Error("Fixture id belongs to unrelated data");
      if (existing && !reset && !cleanup) throw new Error("Fixture exists; use --reset explicitly to restart its synthetic journey");
      if (reset || cleanup) {
        await sql`select set_config('app.allow_locked_order_delete','on',true)`.execute(trx);
        await sql`delete from public.order_payments where order_id=${ORDER_ID}::uuid`.execute(trx);
        await sql`delete from public.orders where id=${ORDER_ID}::uuid and customer_id=${CUSTOMER_ID}::uuid`.execute(trx);
        await sql`delete from public.lead_stage_events where lead_id=${LEAD_ID}::uuid`.execute(trx);
        await sql`delete from public.lead_interactions where lead_id=${LEAD_ID}::uuid`.execute(trx);
        await sql`delete from public.leads where id=${LEAD_ID}::uuid and customer_id=${CUSTOMER_ID}::uuid`.execute(trx);
        await sql`delete from public.customer_zoho_links where customer_id=${CUSTOMER_ID}::uuid`.execute(trx);
        await sql`delete from public.customers where id=${CUSTOMER_ID}::uuid and name='QA Full Flow'`.execute(trx);
      }
      // Fixture-only role switch; the trigger is restored before commit, including cleanup.
      await sql`alter table public.profiles disable trigger profiles_guard_role_update`.execute(trx);
      if (cleanup) {
        await sql`delete from public.zoho_connections where environment=${fixture.environment}`.execute(trx);
        if (snapshot.connection) await sql`insert into public.zoho_connections select * from json_populate_record(null::public.zoho_connections, ${JSON.stringify(snapshot.connection)}::json)`.execute(trx);
        await sql`update public.profiles set is_presales_owner=false where id=${OWNER_ID}::uuid`.execute(trx);
        for (const profile of snapshot.profiles) await sql`update public.profiles set role=(json_populate_record(null::public.profiles, ${JSON.stringify({role: profile.role})}::json)).role, is_presales_owner=${profile.is_presales_owner},is_active=${profile.is_active} where id=${profile.id}::uuid`.execute(trx);
      } else {
        await sql`update public.profiles set is_presales_owner=false where is_presales_owner and id<>${OWNER_ID}::uuid`.execute(trx);
        await sql`update public.profiles set role='admin', is_active=true, is_presales_owner=true where id=${OWNER_ID}::uuid`.execute(trx);
      }
      await sql`alter table public.profiles enable trigger profiles_guard_role_update`.execute(trx);
    });
    if (cleanup) { unlinkSync(SNAPSHOT_PATH); console.log("Owned full-flow fixture removed and previous local role/connection restored"); return; }

    const key = Buffer.from(fixture.tokenEncryptionKeyBase64, "base64");
    if (key.length !== 32) throw new Error("fixture token key must decode to 32 bytes");
    const access = encryptToken("fixture-access-token", key, fixture.aad);
    const refresh = encryptToken("fixture-refresh-token", key, fixture.aad);

    await db.transaction().execute(async (trx) => {
      await sql`
        insert into public.customers (id, name, mobile, email, created_by)
        values (${CUSTOMER_ID}::uuid, 'QA Full Flow', '90000011', 'qa.fullflow@example.invalid', ${OWNER_ID}::uuid)
        on conflict (id) do nothing
      `.execute(trx);

      await sql`
        insert into public.leads (id, customer_id, lead_ref, name, contact_channel, owner_id, lead_status, funnel_stage, first_initiated_at)
        values (${LEAD_ID}::uuid, ${CUSTOMER_ID}::uuid, ${"FULLFLOW-JOURNEY-QA"}, 'QA Full Flow', 'Other', ${OWNER_ID}::uuid, 'Active', 'Qualify Lead', now())
        on conflict (id) do nothing
      `.execute(trx);

      await sql`
        insert into public.orders (
          id, customer_id, consultant_id, appointment_id, lead_id,
          seq_year, seq_num, display_id,
          property_type, development, site_address, unit_type, move_in_date,
          price_quoted_cents, deposit_cents, freight_mode, channel,
          extra_install_sgd_cents, discount_bps, promo_label,
          general_notes, is_draft, product_line
        ) values (
          ${ORDER_ID}::uuid, ${CUSTOMER_ID}::uuid, ${OWNER_ID}::uuid, null, ${LEAD_ID}::uuid,
          2026, 98002, '',
          'HDB', 'QA Estate', '2 Fixture Way', '4-room', null,
          473000, 236500, 'air', 'standard',
          0, 0, null,
          'QA full-flow fixture', false, 'curtain'
        )
        on conflict (id) do nothing
      `.execute(trx);

      await sql`
        insert into public.order_status_events (order_id, status, note, created_by)
        select ${ORDER_ID}::uuid, 'order_recorded', 'QA full-flow fixture', ${OWNER_ID}::uuid
        where not exists (
          select 1 from public.order_status_events
          where order_id = ${ORDER_ID}::uuid and note = 'QA full-flow fixture'
        )
      `.execute(trx);

      await sql`
        insert into public.rooms (id, order_id, type, label, position)
        values (${ROOM_ID}::uuid, ${ORDER_ID}::uuid, 'Living Room', 'Living Room', 0)
        on conflict (id) do nothing
      `.execute(trx);

      const day = await sql<{ id: string }>`
        select id from public.curtain_types where status = 'Active' and category = 'Day' order by created_at, id limit 1
      `.execute(trx);
      const night = await sql<{ id: string }>`
        select id from public.curtain_types where status = 'Active' and category = 'Night' order by created_at, id limit 1
      `.execute(trx);
      await sql`
        insert into public.windows (id, room_id, position, width_cm, height_cm, draw, day_curtain_type_id, night_curtain_type_id)
        values (
          ${WINDOW_ID}::uuid, ${ROOM_ID}::uuid, 0, 200, 250, 'Double',
          ${day.rows[0]?.id ?? null}::uuid, ${night.rows[0]?.id ?? null}::uuid
        )
        on conflict (id) do update set
          width_cm = excluded.width_cm, height_cm = excluded.height_cm,
          draw = excluded.draw,
          day_curtain_type_id = excluded.day_curtain_type_id,
          night_curtain_type_id = excluded.night_curtain_type_id
      `.execute(trx);

      await sql`
        insert into public.zoho_connections (
          id, environment, status, accounts_server, api_domain,
          organization_id, organization_name, currency_code, country_code,
          requested_scopes, verified_capabilities, candidate_organizations,
          refresh_token_ciphertext, refresh_token_nonce, refresh_token_tag,
          access_token_ciphertext, access_token_nonce, access_token_tag,
          access_token_expires_at, key_version,
          estimate_crm_key_api_name, estimate_crm_key_id, estimate_template_id,
          connected_by, connected_at, last_verified_at
        ) values (
          ${CONNECTION_ID}::uuid, ${fixture.environment}, 'connected',
          ${fixture.accountsServer}, ${fixture.apiDomain},
          ${fixture.organizationId}, ${fixture.organizationName}, 'SGD', 'SG',
          ${`{${ZOHO_SCOPES.map((s) => `"${s}"`).join(",")}}`}::text[], '{}'::jsonb, '[]'::jsonb,
          ${refresh.ciphertext}, ${refresh.nonce}, ${refresh.tag},
          ${access.ciphertext}, ${access.nonce}, ${access.tag},
          now() + interval '7 days', 1,
          'cf_crm_quote_key', 'fixture-field-id', 'fixture-template-id',
          ${OWNER_ID}::uuid, now(), now()
        )
        on conflict (environment) do update set
          status = excluded.status,
          accounts_server = excluded.accounts_server,
          api_domain = excluded.api_domain,
          organization_id = excluded.organization_id,
          organization_name = excluded.organization_name,
          currency_code = excluded.currency_code,
          country_code = excluded.country_code,
          requested_scopes = excluded.requested_scopes,
          refresh_token_ciphertext = excluded.refresh_token_ciphertext,
          refresh_token_nonce = excluded.refresh_token_nonce,
          refresh_token_tag = excluded.refresh_token_tag,
          access_token_ciphertext = excluded.access_token_ciphertext,
          access_token_nonce = excluded.access_token_nonce,
          access_token_tag = excluded.access_token_tag,
          access_token_expires_at = excluded.access_token_expires_at,
          estimate_crm_key_api_name = excluded.estimate_crm_key_api_name,
          estimate_crm_key_id = excluded.estimate_crm_key_id,
          estimate_template_id = excluded.estimate_template_id,
          last_error = null, last_verified_at = now()
      `.execute(trx);
    });

    console.log(`full-flow fixture ready:`);
    console.log(`  order ${ORDER_ID} (order_recorded, total S$4730.00, deposit S$2365.00)`);
    console.log(`  customer ${CUSTOMER_ID} — NO zoho link (flow creates the contact)`);
    console.log(`  zoho connection env "${fixture.environment}" org ${fixture.organizationId}`);
    console.log(`  journey: http://localhost:3006/orders/${ORDER_ID}`);
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
