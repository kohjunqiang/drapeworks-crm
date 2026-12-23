"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Search } from "lucide-react";

import { PhoneInput } from "@/components/forms/phone-input";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { searchCustomers } from "@/lib/actions/leads";

export type CustomerChoice =
  | { mode: "existing"; customer_id: string; label: string }
  | { mode: "new"; name: string; mobile: string };

/** The customer a lead already belongs to (the picker's starting choice). */
export type LeadCustomer = { id: string; name: string; mobile: string | null; telegram_chat_id: string | null };

/** "<name> · <mobile or Telegram>", in plain words when neither is on file. */
export function customerContactLabel(customer: { mobile: string | null; telegram_chat_id: string | null }): string {
  return customer.mobile ?? (customer.telegram_chat_id ? `Telegram ${customer.telegram_chat_id}` : "No mobile or Telegram on file");
}

export function existingCustomerChoice(customer: LeadCustomer): CustomerChoice {
  return { mode: "existing", customer_id: customer.id, label: `${customer.name} · ${customerContactLabel(customer)}` };
}

/**
 * The lead's own customer while it is the current choice and has no mobile on
 * file — the one case where booking offers to add the number. A different
 * existing customer is never edited from here.
 */
export function ownCustomerMissingMobile(choice: CustomerChoice, leadCustomer: LeadCustomer | null): LeadCustomer | null {
  if (choice.mode !== "existing" || !leadCustomer) return null;
  return choice.customer_id === leadCustomer.id && !leadCustomer.mobile ? leadCustomer : null;
}

export function newCustomerMobileSeed(ownMobile: string, defaultMobile: string | null): string {
  return ownMobile !== "" ? ownMobile : (defaultMobile ?? "");
}

/**
 * What bookAppointment receives for the current choice. Server mode "new" edits
 * the lead's own customer's contact (it never creates a second customer), so a
 * mobile typed for that customer is sent that way under its current name.
 */
export function bookingCustomerPayload(choice: CustomerChoice, leadCustomer: LeadCustomer | null, ownMobile: string) {
  if (choice.mode === "new") {
    return { mode: "new" as const, name: choice.name.trim(), mobile: choice.mobile.trim() };
  }
  const own = ownCustomerMissingMobile(choice, leadCustomer);
  const mobile = ownMobile.trim();
  return own && mobile
    ? { mode: "new" as const, name: own.name, mobile }
    : { mode: "existing" as const, customer_id: choice.customer_id };
}

// Taken from the action rather than restated. order_count comes back as a
// bigint, which node-pg does NOT parse — it arrives as a string at runtime even
// though the column is numeric. Every use goes through Number().
type Match = Awaited<ReturnType<typeof searchCustomers>>[number];

function MobileField({ value, onChange, required, hintId }: {
  value: string;
  onChange: (mobile: string) => void;
  required: boolean;
  hintId?: string;
}) {
  return (
    <div>
      <Label
        htmlFor="customer-mobile"
        className="text-xs font-medium uppercase tracking-wide text-slate-500"
      >
        Mobile {required ? <span className="text-red-600">*</span> : null}
      </Label>
      <PhoneInput
        id="customer-mobile"
        value={value}
        onChange={onChange}
        placeholder="e.g. 9843 9326"
        required={required}
        label="Mobile"
        aria-describedby={hintId}
        inputClassName="mt-1 h-9 border border-slate-200 w-full rounded-md bg-white px-3 text-sm outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-100"
        selectClassName="mt-1 h-9 border border-slate-200 w-full rounded-md bg-white px-3 text-sm outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-100"
      />
      {hintId ? (
        <p id={hintId} className="mt-1 text-xs text-slate-500">
          Saved to this customer when you book.
        </p>
      ) : null}
    </div>
  );
}

export function CustomerPicker({
  defaultName,
  defaultMobile,
  mobileRequired = true,
  value,
  onChange,
  leadCustomer = null,
  ownMobile,
  onOwnMobileChange,
}: {
  defaultName: string;
  defaultMobile: string | null;
  mobileRequired?: boolean;
  value: CustomerChoice;
  onChange: (choice: CustomerChoice) => void;
  /** The lead's current customer; it gets a Mobile field when it has none. */
  leadCustomer?: LeadCustomer | null;
  ownMobile: string;
  onOwnMobileChange: (mobile: string) => void;
}) {
  const [term, setTerm] = useState(defaultMobile ?? defaultName);
  const [matches, setMatches] = useState<Match[]>([]);
  const [searched, setSearched] = useState(false);
  const [pending, start] = useTransition();
  const missingMobile = ownCustomerMissingMobile(value, leadCustomer);

  function search(value = term) {
    start(async () => {
      setMatches(await searchCustomers(value));
      setSearched(true);
    });
  }

  // The pre-filled mobile is searched as soon as the picker opens, so an
  // existing customer with that number is offered without an extra click.
  const autoSearched = useRef(false);
  useEffect(() => {
    if (autoSearched.current) return;
    autoSearched.current = true;
    if ((defaultMobile ?? "").replace(/\D/g, "").length >= 4) search(defaultMobile ?? "");
    // Mount-only: later edits are searched on demand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
        Customer
      </p>

      <div className="mt-2 flex gap-2">
        <Label htmlFor="customer-search" className="sr-only">
          Search customers
        </Label>
        <Input
          id="customer-search"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          // Enter inside a dialog form would submit the booking instead of
          // running the search the consultant is plainly in the middle of.
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              search();
            }
          }}
          placeholder="Search by mobile or name"
          className="h-9 border-slate-200"
        />
        <Button
          type="button"
          variant="outline"
          size="lg"
          onClick={() => search()}
          disabled={pending || term.trim().length < 2}
        >
          <Search aria-hidden />
          {pending ? "…" : "Search"}
        </Button>
      </div>

      {searched && matches.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {matches.map((m) => {
            const selected =
              value.mode === "existing" && value.customer_id === m.id;
            const orders = Number(m.order_count);
            return (
              <li key={m.id}>
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onChange(existingCustomerChoice({ id: m.id, name: m.name, mobile: m.mobile, telegram_chat_id: m.telegram_chat_id }))}
                  className={`w-full rounded-md border px-3 py-2 text-left text-sm focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-teal-600/50 ${
                    selected
                      ? "border-teal-600 bg-teal-50"
                      : "border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  <span className="font-medium text-slate-900">{m.name}</span>
                  <span className="text-slate-500"> · {customerContactLabel(m)}</span>
                  {/* Duplicate names are common; the order count disambiguates. */}
                  <span className="ml-2 text-xs text-slate-400">
                    {orders} order{orders === 1 ? "" : "s"}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      {searched && matches.length === 0 ? (
        <p className="mt-2 text-xs text-slate-500">
          No existing customer matched — a new one will be created.
        </p>
      ) : null}

      <button
        type="button"
        aria-pressed={value.mode === "new"}
        onClick={() =>
          onChange({
            mode: "new",
            name: defaultName,
            mobile: newCustomerMobileSeed(ownMobile, defaultMobile),
          })
        }
        className={`mt-2 w-full rounded-md border px-3 py-2 text-left text-sm focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-teal-600/50 ${
          value.mode === "new"
            ? "border-teal-600 bg-teal-50"
            : "border-slate-200 hover:bg-slate-50"
        }`}
      >
        {leadCustomer ? "Change this customer's name or mobile" : "Create new customer from this lead"}
      </button>

      {value.mode === "new" ? (
        <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div>
            <Label
              htmlFor="customer-name"
              className="text-xs font-medium uppercase tracking-wide text-slate-500"
            >
              Name
            </Label>
            <Input
              id="customer-name"
              value={value.name}
              onChange={(e) => onChange({ ...value, name: e.target.value })}
              required
              className="mt-1 h-9 border-slate-200"
            />
          </div>
          {/* Mobile is required only when the lead has no other identity key
              (an existing mobile or Telegram chat). */}
          <MobileField
            value={value.mobile}
            onChange={(mobile) => onChange({ ...value, mobile })}
            required={mobileRequired}
          />
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <p className="text-xs text-slate-600">
            Booking as <span className="font-medium">{value.label}</span>.
          </p>
          {missingMobile ? (
            <MobileField
              value={ownMobile}
              onChange={onOwnMobileChange}
              required={!missingMobile.telegram_chat_id}
              hintId="own-customer-mobile-hint"
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
