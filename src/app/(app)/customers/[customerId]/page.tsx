import Link from "next/link";
import { notFound } from "next/navigation";

import { CustomerContactForm } from "@/components/customers/customer-contact-form";
import { MergeCustomersDialog } from "@/components/customers/merge-customers-dialog";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { unmergedLeadSql } from "@/lib/leads/live-lead";
import { loadPastCustomerIds } from "@/lib/customers/past-customer";
import { formatSGD } from "@/lib/money";
import { StatusBadge } from "@/components/orders/status-badge";
import { PastCustomerBadge } from "@/components/customers/past-customer-badge";
import { loadCustomerEnquiryGroups } from "@/lib/customers/enquiry-groups";
import { enquiryDateRange } from "@/lib/leads/enquiries";
import type { FulfilmentStatus } from "@/lib/db/schema";

export const dynamic = "force-dynamic";

const dateText = (value: Date | string) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(value));

export default async function CustomerPage({ params }: { params: Promise<{ customerId: string }> }) {
  const session = await requireRole(["consultant", "admin"]);
  const customerId = (await params).customerId;
  const customer = await db.selectFrom("customers").selectAll().where("id", "=", customerId).executeTakeFirst();
  if (!customer) notFound();

  if (customer.merged_into_id) {
    const survivor = await db.selectFrom("customers").select(["id", "name"]).where("id", "=", customer.merged_into_id).executeTakeFirst();
    return <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
      <Link href="/customers" className="mb-4 inline-flex text-sm font-medium text-slate-500 hover:text-slate-900">← Back to Customers</Link>
      <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
        <h1 className="text-2xl font-bold text-slate-900">{customer.name}</h1>
        <p className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
          This customer was merged into {survivor ? <Link href={`/customers/${survivor.id}`} className="font-medium text-teal-700 hover:underline">{survivor.name}</Link> : "another customer"}
          {customer.merged_at ? ` on ${dateText(customer.merged_at)}` : ""}. The record is read-only.
        </p>
      </section>
    </main>;
  }

  const [zohoLink, leads, jobs, profiles] = await Promise.all([
    db.selectFrom("customer_zoho_links").selectAll().where("customer_id", "=", customerId).executeTakeFirst(),
    db.selectFrom("leads").select(["id", "lead_ref", "funnel_stage", "lead_status", "owner_id", "assigned_consultant_id", "created_at", "is_archived", "cycle"])
      // Merged-away leads are earlier cycles of the survivor, not leads.
      .where("customer_id", "=", customerId).where(unmergedLeadSql()).orderBy("created_at", "desc").execute(),
    db.selectFrom("orders").select(["id", "display_id", "current_status", "price_quoted_cents", "created_at", "is_draft", "stage", "lead_id"])
      .where("customer_id", "=", customerId).orderBy("created_at", "desc").execute(),
    db.selectFrom("profiles").select(["id", "full_name"]).execute(),
  ]);
  const ownerNames = new Map(profiles.map((profile) => [profile.id, profile.full_name ?? "Unnamed"]));
  // PM 4: quotes and orders grouped by enquiry, with each enquiry's outcome.
  const { groups: enquiryGroups, groupedJobIds: grouped } = await loadCustomerEnquiryGroups(
    db,
    leads.map((lead) => ({ id: lead.id, leadRef: lead.lead_ref, cycle: lead.cycle, funnelStage: lead.funnel_stage })),
  );
  const notSubmitted = jobs.filter((job) => job.is_draft);
  const unlinked = jobs.filter((job) => !job.is_draft && !grouped.has(job.id));
  // Phase 18 §F: an Order in an earlier enquiry of the customer's lead.
  const pastCustomer = (await loadPastCustomerIds(db, [customerId])).has(customerId);

  return <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
    <Link href="/customers" className="mb-4 inline-flex text-sm font-medium text-slate-500 hover:text-slate-900">← Back to Customers</Link>
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <div className="flex flex-wrap items-center gap-2"><h1 className="text-2xl font-bold text-slate-900">{customer.name}</h1>{pastCustomer && <PastCustomerBadge/>}</div>
        <p className="mt-1 text-sm text-slate-500">{customer.mobile ?? "No mobile"}{customer.telegram_chat_id ? ` · Telegram ${customer.telegram_chat_id}` : ""}</p>
      </div>
      {session.profile.role === "admin" ? <MergeCustomersDialog customerId={customer.id} customerName={customer.name}/> : null}
    </div>

    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6 lg:col-span-1">
        <h2 className="mb-3 font-semibold text-slate-900">Contact details</h2>
        <CustomerContactForm customer={{
          id: customer.id,
          name: customer.name,
          mobile: customer.mobile,
          telegram_chat_id: customer.telegram_chat_id,
          email: customer.email,
          salutation: customer.salutation,
          updated_at: customer.updated_at.toISOString(),
        }}/>
        <div className="mt-4 border-t border-slate-100 pt-3 text-sm">
          <h3 className="text-xs font-medium uppercase tracking-wide text-slate-500">Zoho link</h3>
          <p className="mt-1 text-slate-700">{zohoLink ? zohoLink.zoho_contact_id : "Not linked"}</p>
          {customer.identity_suppressed ? <p className="mt-2 text-xs text-slate-500">Identity kept separate{customer.identity_note ? `: ${customer.identity_note}` : "."}</p> : null}
        </div>
      </section>

      <div className="space-y-4 lg:col-span-2">
        <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
          <h2 className="mb-3 font-semibold text-slate-900">Lead</h2>
          {leads.length === 0 ? <p className="text-sm text-slate-500">No lead is linked to this customer.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-sm">
            <thead><tr className="border-b border-slate-200 text-left text-xs font-medium uppercase tracking-wide text-slate-500"><th className="py-2">Reference</th><th>Stage</th><th>Status</th><th>Owner</th><th>Created</th></tr></thead>
            <tbody>{leads.map((lead) => <tr key={lead.id} className="border-b border-slate-100 last:border-b-0">
              <td className="py-2"><Link href={`/leads/${lead.id}`} className="font-medium text-teal-700 hover:underline">{lead.lead_ref}</Link>{lead.is_archived ? <span className="ml-2 text-xs text-slate-400">archived</span> : null}</td>
              <td>{lead.funnel_stage}</td><td>{lead.lead_status}</td><td>{ownerNames.get(lead.assigned_consultant_id ?? lead.owner_id ?? "") ?? "Unassigned"}</td><td>{dateText(lead.created_at)}</td>
            </tr>)}</tbody>
          </table></div>}
        </section>

        <section aria-label="Quotes and orders" className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
          <h2 className="mb-3 font-semibold text-slate-900">Quotes and orders</h2>
          {jobs.length === 0 && enquiryGroups.every((group) => group.jobs.length === 0) ? <p className="text-sm text-slate-500">No quotes or orders yet.</p> : (
            <div className="space-y-4">
              {enquiryGroups.filter((group) => group.current || group.jobs.length > 0).map((group) => (
                <div key={`${group.leadId}-${group.cycle}`}>
                  <h3 className="text-sm font-medium text-slate-700">
                    {leads.length > 1 ? `Lead ${group.leadRef} · ` : ""}Enquiry {group.cycle}
                    {group.current ? " (current)" : ` · ${enquiryDateRange(group.from, group.to)}`}
                    {group.outcome ? <span className="text-slate-500"> · {group.current ? group.outcome : `ended ${group.outcome}`}</span> : null}
                  </h3>
                  {group.jobs.length === 0 ? <p className="mt-1 text-sm text-slate-500">No quotes in this enquiry.</p> : (
                    <ul className="mt-1 divide-y divide-slate-100">
                      {group.jobs.map((job) => (
                        <li key={job.id} className="flex flex-wrap items-center gap-2 py-1.5 text-sm">
                          <Link href={`/orders/${job.id}`} className="inline-flex min-h-11 items-center font-mono font-medium text-teal-700 hover:underline sm:min-h-0">{job.displayId}</Link>
                          <StatusBadge status={job.currentStatus as FulfilmentStatus} declined={job.stage === "declined"}/>
                          <span className="tabular-nums text-slate-700">{formatSGD(job.totalCents)}</span>
                          {job.declinedReason ? <span className="text-xs text-slate-500">{job.declinedReason}</span> : null}
                          <span className="text-xs text-slate-500">{dateText(job.createdAt)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
              {[["Not submitted", notSubmitted], ["Not linked to an enquiry", unlinked]].map(([title, rows]) => (rows as typeof jobs).length ? (
                <div key={title as string}>
                  <h3 className="text-sm font-medium text-slate-700">{title as string}</h3>
                  <ul className="mt-1 divide-y divide-slate-100">
                    {(rows as typeof jobs).map((job) => (
                      <li key={job.id} className="flex flex-wrap items-center gap-2 py-1.5 text-sm">
                        <Link href={`/orders/${job.id}`} className="inline-flex min-h-11 items-center font-mono font-medium text-teal-700 hover:underline sm:min-h-0">{job.display_id}</Link>
                        <StatusBadge status={job.current_status} declined={job.stage === "declined"} notSubmitted={job.is_draft}/>
                        <span className="tabular-nums text-slate-700">{formatSGD(job.price_quoted_cents)}</span>
                        <span className="text-xs text-slate-500">{dateText(job.created_at)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null)}
            </div>
          )}
        </section>
      </div>
    </div>
  </main>;
}
