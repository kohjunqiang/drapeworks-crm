import { sql, type Kysely } from "kysely";

// The six product rules are part of the feature definition — immutable seeds,
// not test fixtures. Only the pre-sales rule ships enabled; every post-sales
// stage rule starts disabled until an admin turns it on and sets timing.
// Labels/descriptions are what the queue and the admin settings page render.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    insert into public.reminder_rules (key, label, description, enabled, delay_days, repeat_days, position)
    values
      (
        'lead_next_action',
        'Scheduled lead follow-up',
        'Active leads with a scheduled next action date. Due on the lead''s next action date plus the configured delay. Only scheduled next actions appear here — undated Reply Required and Send Quotation work stays in the Leads queue.',
        true, 0, null, 0
      ),
      (
        'po_ready',
        'Send to vendor',
        'Order has a purchase order ready. Due once the order has waited at PO Ready for the configured delay.',
        false, 0, null, 10
      ),
      (
        'sent_to_vendor',
        'Check production status',
        'Order is with the vendor. Due once it has waited at Sent to Vendor for the configured delay.',
        false, 0, null, 20
      ),
      (
        'sent_logistic',
        'Arrange shipment',
        'Vendor confirmed; shipment needs arranging. Due once the order has waited at Sent to Logistic Partner for the configured delay.',
        false, 0, null, 30
      ),
      (
        'shipping_sg',
        'Check arrival and inspect',
        'Shipment is on the way to Singapore. Due once the order has waited at Shipping to SG for the configured delay.',
        false, 0, null, 40
      ),
      (
        'delivered_checked',
        'Arrange fulfilment',
        'Order delivered and checked with no active fulfilment arrangement booked. Due once it has waited at Delivered & Checked for the configured delay.',
        false, 0, null, 50
      )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Receipts reference rule keys — remove them first so the seed rows can go.
  await sql`delete from public.reminder_read_receipts`.execute(db);
  await sql`delete from public.reminder_rules`.execute(db);
}
