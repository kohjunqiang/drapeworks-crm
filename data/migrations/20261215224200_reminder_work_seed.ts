import { sql, type Kysely } from "kysely";

// Feature definition only: every replacement milestone ships disabled and the
// pilot flag ships off, so legacy reminders remain authoritative until an
// admin explicitly opts in. No staff member or escalation recipient is seeded;
// coverage and routing are configured against real profiles later.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    insert into public.reminder_work_settings (
      singleton, pilot_enabled, escalation_recipient_profile_id, version
    ) values (true, false, null, 0)
  `.execute(db);

  await sql`
    insert into public.reminder_work_milestone_defs (
      milestone, stage, responsibility, label, description, offset_days,
      replacement_enabled, legacy_rule_key, sort_position
    ) values
      (
        'lead_scheduled_action', 'pre_appointment', null,
        'Scheduled lead action',
        'Active dated lead work. Responsibility is derived from the lead stage: intake before appointment work, consultation and sales afterwards. Unrelated dated lead work is preserved.',
        null, false, null, 0
      ),
      (
        'appointment_prepare', 'pre_appointment', 'consultation_sales',
        'Confirm / attend appointment',
        'Alerts one Singapore calendar day before a scheduled consultation and again on the appointment day. Rescheduling moves the same task; cancellation withdraws it.',
        null, false, null, 10
      ),
      (
        'appointment_followup', 'post_appointment', 'consultation_sales',
        'Follow up after consultation',
        'Follow-up checkpoints fall 1, 4, 7, 15 and 30 calendar days after an attended consultation. Cancelled and no-show visits do not start checkpoints.',
        null, false, null, 20
      ),
      (
        'deposit_po_handover', 'post_sales', 'consultation_sales',
        'Generate PO and hand over',
        'Due on the explicit actual deposit receipt date. Complete only when the required current PO files exist and the PO handover is recorded; PO Ready alone is not evidence.',
        0, false, null, 30
      ),
      (
        'vendor_send', 'post_sales', 'vendor_management',
        'Send PO to vendor',
        'Due one calendar day after actual deposit receipt. Complete from the existing explicit manual vendor-send confirmation, never from an inferred status.',
        1, false, 'po_ready', 40
      ),
      (
        'vendor_check', 'post_sales', 'vendor_management',
        'Check order status',
        'Due seven calendar days after actual deposit receipt. Complete from an explicit vendor check logged with outcome, actor and time.',
        7, false, 'sent_to_vendor', 50
      ),
      (
        'shipping_arrangement', 'post_sales', 'logistics',
        'Arrange shipping',
        'Due eight calendar days after actual deposit receipt. Complete from an explicit shipping arrangement, separately from later freight details.',
        8, false, 'sent_logistic', 60
      ),
      (
        'shipping_handover', 'post_sales', 'logistics',
        'Update shipping details and hand over',
        'Due ten calendar days after actual deposit receipt. Requires complete required shipment details plus an explicit handover to fulfilment or the shared queue.',
        10, false, null, 70
      ),
      (
        'arrival_inspection', 'post_sales', 'logistics',
        'Check arrival and inspect',
        'Starts when a required shipment has an explicit actual departure date and stays open until every required shipment is arrived and checked.',
        0, false, 'shipping_sg', 80
      ),
      (
        'installation_booking', 'post_sales', 'installation',
        'Arrange installation',
        'Due four calendar days after the last required shipment actually departs overseas for Singapore. Complete when an active installation booking exists.',
        4, false, 'delivered_checked', 90
      ),
      (
        'final_collection', 'post_sales', 'final_collection',
        'Review outstanding balance',
        'Starts when installation completion is confirmed and remains open while a balance is outstanding. Payment evidence, never a reminder click, clears it.',
        0, false, null, 100
      )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`delete from public.reminder_work_milestone_defs`.execute(db);
  await sql`delete from public.reminder_work_settings`.execute(db);
}
