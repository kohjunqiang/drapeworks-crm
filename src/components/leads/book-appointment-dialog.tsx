"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { DialogActionBar } from "@/components/forms/form-action-bar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { bookAppointment } from "@/lib/actions/appointments";

import { CustomerMatchPanel, type CustomerMatch } from "@/components/customers/customer-match-panel";

import { bookingCustomerPayload, CustomerPicker, existingCustomerChoice, type CustomerChoice, type LeadCustomer } from "./customer-picker";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";
const FIELD = "mt-1 h-9 border-slate-200";

export function BookAppointmentDialog({
  leadId,
  leadName,
  leadMobile,
  leadCustomer = null,
  leadHasTelegram = false,
  expectedUpdatedAt,
  development,
  consultants,
  onBooked,
  beforeOpen,
}: {
  leadId: string;
  leadName: string;
  leadMobile: string | null;
  /** The lead's current customer: the picker starts on it, not on "create new". */
  leadCustomer?: LeadCustomer | null;
  leadHasTelegram?: boolean;
  expectedUpdatedAt?: string;
  development: string | null;
  consultants: { id: string; full_name: string | null }[];
  onBooked?: () => void | Promise<void>;
  // Runs before the dialog opens — callers with unsaved edits use it for the
  // existing discard-confirmation convention so a booked appointment cannot
  // silently overwrite pending input.
  beforeOpen?: () => boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const initialCustomer = (): CustomerChoice => leadCustomer
    ? existingCustomerChoice(leadCustomer)
    : { mode: "new", name: leadName, mobile: leadMobile ?? "" };
  const [customer, setCustomer] = useState<CustomerChoice>(initialCustomer);
  // The mobile typed for the lead's own customer when it has none on file.
  const [ownMobile, setOwnMobile] = useState("");
  const [collision, setCollision] = useState<CustomerMatch | null>(null);
  // A different customer choice is a different submission: drop a stale match.
  const chooseCustomer = (choice: CustomerChoice) => { setCustomer(choice); setCollision(null); };
  const changeOwnMobile = (mobile: string) => { setOwnMobile(mobile); setCollision(null); };

  // Deliberately onSubmit rather than <form action={fn}>: React resets a form
  // that has an action prop once the action settles, so a booking rejected for
  // a bad mobile would come back with every field blank.
  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    book(event.currentTarget);
  }

  // The confirmed Link target is passed explicitly by the Link button only.
  function book(form: HTMLFormElement, linkCustomerId?: string) {
    const formData = new FormData(form);
    // Convert optional blank fields to undefined. Duration can then use its
    // schema default instead of coercing an empty string to zero.
    const opt = (key: string) => String(formData.get(key) ?? "").trim() || undefined;

    start(async () => {
      try {
        const result = await bookAppointment({
          lead_id: leadId,
          consultant_id: formData.get("consultant_id"),
          date: formData.get("date"),
          time: formData.get("time"),
          duration_mins: opt("duration_mins"),
          expected_updated_at: expectedUpdatedAt,
          link_customer_id: linkCustomerId,
          development: opt("development"),
          address: formData.get("address"),
          notes: opt("notes"),
          customer: bookingCustomerPayload(customer, leadCustomer, ownMobile),
        });
        if (!result.ok) {
          setCollision(result.collision ?? null);
          toast.error(result.error);
          return;
        }
        setCollision(null);
        toast.success("Appointment booked");
        setOpen(false);
        // The booking is already committed at this point — a failed refresh
        // must not surface as a booking failure or reopen the dialog.
        try {
          await onBooked?.();
        } catch {
          toast.error("Appointment booked — reload the page to see it.");
        }
        router.refresh();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not book");
      }
    });
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {/* The trigger renders its own <button>, styled like every other teal CTA
          in the app — same as nav/mobile-menu.tsx and nav/user-menu.tsx. */}
      <DialogTrigger type="button" data-book-appointment-trigger onClick={event => { event.preventBaseUIHandler(); /* preventDefault does not stop Base UI's own trigger open. */ if (beforeOpen && !beforeOpen()) return; setCustomer(initialCustomer()); setOwnMobile(""); setCollision(null); setOpen(true); }} className="inline-flex min-h-11 sm:min-h-0 shrink-0 items-center justify-center gap-2 bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 rounded font-medium text-sm outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
        Book appointment
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg max-h-[85dvh] overflow-y-auto md:scroll-pb-24">
        <DialogHeader>
          <DialogTitle>Book consultation</DialogTitle>
          <DialogDescription>{leadName}</DialogDescription>
        </DialogHeader>

        {/* The portal moves the DOM out of the parent lead form, but React
            still bubbles synthetic events through the component tree. Submit
            and change stop here so booking cannot trigger the parent's save
            or its dirty tracking. */}
        <form onSubmit={event => { event.stopPropagation(); onSubmit(event); }}
          onChange={event => event.stopPropagation()} className="space-y-3">
          <div>
            <Label htmlFor="consultant_id" className={LABEL}>Assigned consultant</Label>
            <select id="consultant_id" name="consultant_id" required className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm">
              <option value="">Select consultant</option>
              {consultants.map((consultant) => <option key={consultant.id} value={consultant.id}>{consultant.full_name ?? "Unnamed consultant"}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <Label htmlFor="date" className={LABEL}>
                Date
              </Label>
              <Input
                type="date"
                id="date"
                name="date"
                required
                className={FIELD}
              />
            </div>
            <div>
              <Label htmlFor="time" className={LABEL}>
                Time
              </Label>
              <Input
                type="time"
                id="time"
                name="time"
                required
                className={FIELD}
              />
            </div>
            <div>
              <Label htmlFor="duration_mins" className={LABEL}>
                Minutes
              </Label>
              <Input
                type="number"
                id="duration_mins"
                name="duration_mins"
                defaultValue={90}
                min={15}
                max={480}
                step={15}
                className={FIELD}
              />
            </div>
          </div>

          <div>
            <Label htmlFor="development" className={LABEL}>
              Development
            </Label>
            <Input
              id="development"
              name="development"
              defaultValue={development ?? ""}
              className={FIELD}
            />
          </div>

          <div>
            <Label htmlFor="address" className={LABEL}>
              Installation address <span className="text-red-500">*</span>
            </Label>
            <Input
              id="address"
              name="address"
              placeholder="Block, street, unit"
              required
              className={FIELD}
            />
          </div>

          <div>
            <Label htmlFor="notes" className={LABEL}>
              Notes
            </Label>
            <Textarea
              id="notes"
              name="notes"
              rows={2}
              className="mt-1 min-h-16 border-slate-200"
            />
          </div>

          <CustomerPicker
            defaultName={leadName}
            defaultMobile={leadMobile}
            mobileRequired={!leadMobile && !leadHasTelegram}
            value={customer}
            onChange={chooseCustomer}
            leadCustomer={leadCustomer}
            ownMobile={ownMobile}
            onOwnMobileChange={changeOwnMobile}
          />

          {collision ? <CustomerMatchPanel match={collision} pending={pending} linkLabel="Link customers and book" onLink={(customerId, form) => { if (form) book(form, customerId); }}/> : null}

          <p className="text-xs text-slate-500">
            Creates an event on the shared Drapeworks calendar. The customer is
            not emailed.
          </p>

          <DialogActionBar className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-3 pt-1">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={pending}
              className="bg-teal-600 hover:bg-teal-700 text-white"
            >
              {pending ? "Booking…" : "Book appointment"}
            </Button>
          </DialogActionBar>
        </form>
      </DialogContent>
    </Dialog>
  );
}
