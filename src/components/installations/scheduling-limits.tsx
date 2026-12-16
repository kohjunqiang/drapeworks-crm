"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState, useTransition } from "react";
import { useForm, useWatch } from "react-hook-form";

import { saveSchedulingLimits, type SchedulingLimits } from "@/lib/actions/scheduling-limits";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  schedulingLimitsSchema,
  type SchedulingLimitsFormInput,
  type SchedulingLimitsInput,
} from "@/lib/fulfilment/installation-notice-validation";

type EditableField = "shippingDays" | "windowDays" | "afternoonMaxMinutes" | "bufferMinutes" | "minimumDates";

const editableFields: EditableField[] = [
  "shippingDays",
  "windowDays",
  "afternoonMaxMinutes",
  "bufferMinutes",
  "minimumDates",
];

const fieldCopy: Record<EditableField, { label: string; description: string }> = {
  shippingDays: {
    label: "Shipping buffer (days)",
    description: "Days after the latest reliable shipping assignment. Enter 0 to 90.",
  },
  windowDays: {
    label: "Booking window (days)",
    description: "Search ahead 2 to 60 calendar days. Customers can book weekdays with available crew.",
  },
  afternoonMaxMinutes: {
    label: "Afternoon maximum (minutes)",
    description: "Longest job allowed in a PM slot, from 1 to 480.",
  },
  bufferMinutes: {
    label: "Travel and lunch buffer (minutes)",
    description: "Required gap between AM and PM work, from 0 to 240.",
  },
  minimumDates: {
    label: "Minimum bookable dates",
    description: "Require 2 to 14 distinct available weekdays before sharing a new customer link.",
  },
};

type Props = {
  initialSettings: SchedulingLimits;
};

function formValues(settings: SchedulingLimits): SchedulingLimitsFormInput {
  return {
    shippingDays: String(settings.shippingDays),
    windowDays: String(settings.windowDays),
    afternoonMaxMinutes: String(settings.afternoonMaxMinutes),
    bufferMinutes: String(settings.bufferMinutes),
    minimumDates: String(settings.minimumDates),
    expectedVersion: settings.version,
  };
}

export function SchedulingLimitsForm({ initialSettings }: Props) {
  const [pending, startTransition] = useTransition();
  const [savedLimits, setSavedLimits] = useState(initialSettings);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const form = useForm<SchedulingLimitsFormInput, unknown, SchedulingLimitsInput>({
    resolver: zodResolver(schedulingLimitsSchema),
    defaultValues: formValues(initialSettings),
  });
  const draft = useWatch({ control: form.control });
  const dirty = editableFields.some((field) => String(draft[field] ?? "") !== String(savedLimits[field]));

  const submit = form.handleSubmit((values) => {
    setSaved(false);
    setSaveError(null);
    startTransition(async () => {
      try {
        // Both forms share a version. A notice-only save can advance it safely;
        // a change to these saved limits still needs the usual conflict review.
        const limitsUnchanged = editableFields.every((field) => initialSettings[field] === savedLimits[field]);
        const expectedVersion = limitsUnchanged
          ? Math.max(values.expectedVersion, initialSettings.version)
          : values.expectedVersion;
        const result = await saveSchedulingLimits({ ...values, expectedVersion });
        if (!result.ok) {
          if (result.current) {
            form.setValue("expectedVersion", result.current.version);
            setSavedLimits(result.current);
            setSaveError(
              `The saved limits now use shipping ${result.current.shippingDays} days, window ${result.current.windowDays} days, afternoon maximum ${result.current.afternoonMaxMinutes} minutes, buffer ${result.current.bufferMinutes} minutes, and ${result.current.minimumDates} minimum dates. Review your entries before saving again.`,
            );
          } else {
            setSaveError(result.error);
          }
          return;
        }

        form.reset(formValues(result.data));
        setSavedLimits(result.data);
        setSaved(true);
      } catch {
        setSaveError("Could not save installation scheduling limits. Try again.");
      }
    });
  });

  return (
    <Form {...form}>
      <form onSubmit={submit} noValidate className="space-y-5 rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold text-slate-900">Scheduling limits</h2>
          <p className="text-sm text-slate-600">
            These limits control customer installation date offers and can create follow-up tasks when no dates are available.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {editableFields.map((name) => (
            <FormField
              key={name}
              control={form.control}
              name={name}
              render={({ field }) => (
                <FormItem className={name === "minimumDates" ? "sm:col-span-2" : undefined}>
                  <FormLabel>{fieldCopy[name].label}</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      type="number"
                      inputMode="numeric"
                      disabled={pending}
                      className="min-h-11"
                      onChange={(event) => {
                        field.onChange(event);
                        setSaved(false);
                      }}
                    />
                  </FormControl>
                  <FormDescription>{fieldCopy[name].description}</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
          ))}
        </div>
        {saveError && <p role="alert" className="text-sm text-red-700">{saveError}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={pending || !dirty} className="min-h-11 bg-teal-600 hover:bg-teal-700">
            {pending ? "Saving…" : "Save limits"}
          </Button>
          <p role="status" className="text-sm text-slate-700" aria-live="polite">{saved && "Scheduling limits saved."}</p>
        </div>
      </form>
    </Form>
  );
}
