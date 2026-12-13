"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { CustomerMatchPanel } from "@/components/customers/customer-match-panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateCustomerContact, type CustomerCollisionResult } from "@/lib/actions/customers";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";
const FIELD = "mt-1 h-9 border-slate-200";

export function CustomerContactForm({ customer }: {
  customer: {
    id: string;
    name: string;
    mobile: string | null;
    telegram_chat_id: string | null;
    email: string | null;
    salutation: string | null;
    updated_at: string;
  };
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [collision, setCollision] = useState<CustomerCollisionResult | null>(null);

  // The confirmed Link target is passed explicitly by the Link button only,
  // so Enter (the form's default Save) can never confirm a Link.
  function save(form: HTMLFormElement, linkCustomerId?: string) {
    const data: Record<string, FormDataEntryValue> = Object.fromEntries(new FormData(form));
    if (linkCustomerId) data.link_customer_id = linkCustomerId;
    start(async () => {
      try {
        const result = await updateCustomerContact(data);
        if (!result.ok) {
          setCollision(result.collision ?? null);
          toast.error(result.error);
          return;
        }
        setCollision(null);
        toast.success(result.merged ? "Customers linked and contact saved" : "Customer saved");
        router.refresh();
        if (result.customerId !== customer.id) router.push(`/customers/${result.customerId}`);
      } catch {
        toast.error("Could not save this customer. Please try again.");
      }
    });
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save(event.currentTarget);
  }

  // Editing a contact field makes a shown match stale.
  function onChange(event: React.FormEvent<HTMLFormElement>) {
    const name = (event.target as HTMLInputElement).name;
    if (name === "name" || name === "mobile" || name === "telegram_chat_id") setCollision(null);
  }

  return <form onSubmit={onSubmit} onChange={onChange} className="space-y-3">
    <input type="hidden" name="customer_id" value={customer.id}/>
    <input type="hidden" name="expected_updated_at" value={customer.updated_at}/>
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <Label htmlFor="customer-name" className={LABEL}>Name</Label>
        <Input id="customer-name" name="name" defaultValue={customer.name} required className={FIELD}/>
      </div>
      <div>
        <Label htmlFor="customer-mobile" className={LABEL}>Mobile</Label>
        <Input id="customer-mobile" name="mobile" defaultValue={customer.mobile ?? ""} placeholder="e.g. 9123 4567" className={FIELD}/>
      </div>
      <div>
        <Label htmlFor="customer-telegram" className={LABEL}>Telegram chat ID</Label>
        <Input id="customer-telegram" name="telegram_chat_id" defaultValue={customer.telegram_chat_id ?? ""} inputMode="numeric" pattern={"\\d{5,15}"} title="Telegram chat ID: 5–15 digits, numbers only" aria-describedby="customer-telegram-hint" className={FIELD}/>
        <p id="customer-telegram-hint" className="mt-1 text-xs text-slate-500">5–15 digits, numbers only.</p>
      </div>
      <div>
        <Label htmlFor="customer-email" className={LABEL}>Email</Label>
        <Input id="customer-email" name="email" type="email" defaultValue={customer.email ?? ""} className={FIELD}/>
      </div>
      <div>
        <Label htmlFor="customer-salutation" className={LABEL}>Title</Label>
        <Input id="customer-salutation" name="salutation" defaultValue={customer.salutation ?? ""} maxLength={25} className={FIELD}/>
      </div>
    </div>

    {collision ? <CustomerMatchPanel match={collision} pending={pending} onLink={(customerId, form) => { if (form) save(form, customerId); }}/> : null}

    <div className="flex justify-end">
      <Button type="submit" disabled={pending} className="bg-teal-600 text-white hover:bg-teal-700">
        {pending ? "Saving…" : "Save contact"}
      </Button>
    </div>
  </form>;
}
