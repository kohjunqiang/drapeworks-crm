// Synthetic orders for browser QA against the disposable scheduling database.
// Run after the installation-details fixture has seeded the actor and catalogue.
import { Kysely, PostgresDialect, sql, type Insertable } from "kysely";
import { Pool } from "pg";

import type { DB, OrderShipments, Windows } from "../src/lib/db/schema";
import { STATUS_FLOW } from "../src/lib/status-flow";

const HOST = "127.0.0.1";
const PORT = "55439";
const DATABASE = "dw_fullschedule_local";
const ACTOR = "22222222-2222-4222-8222-2222222222aa";
const DAY_TYPE = "22222222-2222-4222-8222-22222222c002";
const NIGHT_TYPE = "22222222-2222-4222-8222-22222222c003";
const BLIND_TYPE = "22222222-2222-4222-8222-22222222b002";

type WindowFields = Pick<
  Insertable<Windows>,
  "day_curtain_type_id" | "night_curtain_type_id" | "day_track_required" |
  "night_track_required" | "blind_type_id" | "draw"
>;

const blind: WindowFields = { blind_type_id: BLIND_TYPE, draw: "Single Left" };
const single: WindowFields = { day_curtain_type_id: DAY_TYPE, day_track_required: true, draw: "Double" };
const double: WindowFields = { ...single, night_curtain_type_id: NIGHT_TYPE, night_track_required: true };
const hanging: WindowFields = {
  ...double,
  day_track_required: false,
  night_track_required: false,
};

type Fixture = {
  name: string;
  windows: WindowFields[];
  shipments: OrderShipments["category"][];
};

const fixtures: Fixture[] = [
  { name: "Small blind A", windows: [blind], shipments: ["blinds"] },
  { name: "Small blind B", windows: [blind], shipments: ["blinds"] },
  { name: "Large double curtains", windows: [double, double, double, double], shipments: ["curtains", "standard_tracks"] },
  { name: "Existing track hanging", windows: [hanging], shipments: ["curtains"] },
  { name: "Two single curtains", windows: [single, single], shipments: ["curtains", "standard_tracks"] },
];

function guardedConnectionString(): string {
  const raw = process.env.DATABASE_URL ?? "";
  const message = `DATABASE_URL must point to postgresql://${HOST}:${PORT}/${DATABASE}.`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(message);
  }
  if (
    url.protocol !== "postgresql:" || url.hostname !== HOST || url.port !== PORT ||
    url.pathname !== "/" + DATABASE || url.search || url.hash
  ) {
    throw new Error(message);
  }
  return raw;
}

function fixtureId(row: number, suffix: number): string {
  return `5ced0000-0000-4000-8000-${String(row).padStart(6, "0")}${String(suffix).padStart(6, "0")}`;
}

async function main() {
  const db = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: guardedConnectionString(), max: 1, ssl: false }),
    }),
  });

  try {
    const { rows: [target] } = await sql<{ database_name: string; port: number }>`
      select current_database() as database_name, inet_server_port() as port
    `.execute(db);
    if (target?.database_name !== DATABASE || target.port !== Number(PORT)) {
      throw new Error("Connected database does not match the disposable scheduling fixture target.");
    }

    const results = await db.transaction().execute(async (trx) => {
      const output = [];
      const assignedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);

      for (const [index, fixture] of fixtures.entries()) {
        const number = index + 1;
        const reference = `QA-SCHED-${String(number).padStart(2, "0")}`;
        const mobile = String(90002100 + number);
        const orderId = fixtureId(number, 1);
        const customerId = fixtureId(number, 2);
        const roomId = fixtureId(number, 3);
        const existing = await trx.selectFrom("orders")
          .select("display_id")
          .where("id", "=", orderId)
          .executeTakeFirst();

        if (existing) {
          output.push({ fixture: fixture.name, reference, orderId, displayId: existing.display_id, lastFour: mobile.slice(-4), result: "existing" });
          continue;
        }

        await trx.insertInto("customers")
          .values({ id: customerId, created_by: ACTOR, name: `QA Scheduling ${fixture.name}`, mobile })
          .onConflict((conflict) => conflict.column("id").doNothing())
          .execute();
        const order = await trx.insertInto("orders")
          .values({
            id: orderId,
            customer_id: customerId,
            consultant_id: ACTOR,
            order_reference: reference,
            development: "QA Scheduling",
            site_address: `${number} Fixture Way #01-01 Singapore 111111`,
            display_id: "",
            seq_num: 0,
            seq_year: 0,
            is_draft: false,
            product_line: "curtain",
            price_quoted_cents: 100_000,
          })
          .returning("display_id")
          .executeTakeFirstOrThrow();
        await trx.insertInto("rooms")
          .values({ id: roomId, order_id: orderId, label: "Living Room", type: "Living Room", position: 1 })
          .execute();
        await trx.insertInto("windows")
          .values(fixture.windows.map((fields, windowIndex) => ({
            ...fields,
            id: fixtureId(number, 10 + windowIndex),
            room_id: roomId,
            position: windowIndex + 1,
            label: `Opening ${windowIndex + 1}`,
            width_cm: 180,
            height_cm: 210,
          })))
          .execute();

        for (const status of STATUS_FLOW.slice(1, STATUS_FLOW.indexOf("shipping_sg") + 1)) {
          await trx.insertInto("order_status_events")
            .values({ order_id: orderId, status, created_by: ACTOR, note: "Synthetic scheduling QA progression" })
            .execute();
        }
        await trx.insertInto("order_shipments")
          .values(fixture.shipments.map((category) => ({
            order_id: orderId,
            category,
            not_needed: false,
            overseas_freight_number: `${reference}-${category}`,
            overseas_freight_assigned_at: assignedAt,
          })))
          .execute();

        output.push({ fixture: fixture.name, reference, orderId, displayId: order.display_id, lastFour: mobile.slice(-4), result: "created" });
      }

      return output;
    });

    console.table(results);
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not create scheduling QA fixtures.");
  process.exitCode = 1;
});
