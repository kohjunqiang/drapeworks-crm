import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { sql } from "kysely";

import { DetailsForm } from "@/components/leads/phase16-forms";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { survivorLeadId } from "@/lib/leads/live-lead";
import { followedJobFor, jobBand, loadCurrentCycleJobs } from "@/lib/leads/job-band";
import { leadCurrentQuotes, leadValueCents } from "@/lib/leads/current-quotes";
import { withLeadValue } from "@/lib/leads/priority";

export default async function Page({ params }: { params: Promise<{ leadId: string }> }) {
  await requireRole(["consultant", "admin"]);
  const id = (await params).leadId;
  // Phase 18D: the customer is the lead's identity, so the title and the
  // Details form show its name, mobile and Telegram chat, not the retiring
  // leads copies.
  const leadRow = await db.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .selectAll("leads")
    .select([
      "customers.name as customer_name",
      "customers.mobile as customer_mobile",
      "customers.telegram_chat_id as customer_telegram_chat_id",
      sql<string | null>`leads.move_in_date::text`.as("move_in_date_text"),
    ])
    .where("leads.id", "=", id)
    .executeTakeFirst();
  if (!leadRow) notFound();
  const { customer_name, customer_mobile, customer_telegram_chat_id, ...leadFields } = leadRow;
  const lead = { ...leadFields, name: customer_name, mobile: customer_mobile, telegram_chat_id: customer_telegram_chat_id };
  // Phase 18: a merged-away lead is an earlier cycle of its survivor.
  if (lead.merged_into_lead_id) {
    const survivor = await survivorLeadId(db, lead.merged_into_lead_id);
    if (!survivor) notFound();
    redirect(`/leads/${survivor}/edit`);
  }
  const followedJob = followedJobFor(jobBand(await loadCurrentCycleJobs(db, id)));
  // Phase 18 §E / UI 16: the Estimated value field hints at the current quotes.
  const quotes = await leadCurrentQuotes(db, id);
  const priorityLead = withLeadValue(lead, leadValueCents(quotes, lead.estimated_value_cents), quotes.some(quote => quote.status === "sent"));
  const consultants = await db.selectFrom("profiles").select(["id", "full_name"]).where("is_active", "=", true).where("role", "in", ["consultant", "admin"]).execute();
  return <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-8"><Link href={`/leads/${id}`} className="mb-4 inline-flex text-sm font-medium text-slate-500 hover:text-slate-900">← Back to lead</Link><div className="mb-6"><h1 className="break-words text-2xl font-bold">Edit {lead.name}</h1><p className="mt-1 text-sm text-slate-500">Update durable customer and ownership details.</p></div><section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6"><DetailsForm lead={priorityLead} consultants={consultants} followedJob={followedJob}/></section></main>;
}
