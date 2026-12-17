"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState, useSyncExternalStore, useTransition } from "react";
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

type EditableField =
  | "shippingDays"
  | "windowDays"
  | "afternoonMaxMinutes"
  | "bufferMinutes"
  | "minimumDates"
  | "blindMinutes"
  | "singleMinutes"
  | "doubleMinutes"
  | "meshMinutes"
  | "trackOnlyMinutes";

type DurationField = Extract<
  EditableField,
  "blindMinutes" | "singleMinutes" | "doubleMinutes" | "meshMinutes" | "trackOnlyMinutes"
>;

const limitFields: EditableField[] = [
  "shippingDays",
  "windowDays",
  "afternoonMaxMinutes",
  "bufferMinutes",
  "minimumDates",
];

const durationFields: DurationField[] = [
  "blindMinutes",
  "singleMinutes",
  "doubleMinutes",
  "meshMinutes",
  "trackOnlyMinutes",
];

const editableFields: EditableField[] = [...limitFields, ...durationFields];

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
    description: "Longest job allowed in a customer PM slot, from 1 to 480. Staff see a warning before overriding it.",
  },
  bufferMinutes: {
    label: "Travel and lunch buffer (minutes)",
    description: "Required gap between AM and PM work, from 0 to 240.",
  },
  minimumDates: {
    label: "Minimum bookable dates",
    description: "Require 2 to 14 distinct available weekdays before sharing a new customer link.",
  },
  blindMinutes: {
    label: "Blind rate (minutes per opening)",
    description: "Installation time for one blind opening. Use a multiple of 15 from 15 to 480.",
  },
  singleMinutes: {
    label: "Single-curtain rate (minutes per opening)",
    description: "Installation time for one single-curtain opening. Use a multiple of 15 from 15 to 480.",
  },
  doubleMinutes: {
    label: "Double-curtain rate (minutes per opening)",
    description: "Installation time for one double-curtain opening. Use a multiple of 15 from 15 to 480.",
  },
  meshMinutes: {
    label: "Mesh rate (minutes per panel)",
    description: "Installation time for one mesh panel. Use a multiple of 15 from 15 to 480.",
  },
  trackOnlyMinutes: {
    label: "Track-only rate (minutes per opening)",
    description: "Installation time for one track-only opening. Use a multiple of 15 from 15 to 480.",
  },
};

type Props = {
  initialSettings: SchedulingLimits;
};

const subscribeToHydration = () => () => {};

function formValues(settings: SchedulingLimits): SchedulingLimitsFormInput {
  return {
    shippingDays: String(settings.shippingDays),
    windowDays: String(settings.windowDays),
    afternoonMaxMinutes: String(settings.afternoonMaxMinutes),
    bufferMinutes: String(settings.bufferMinutes),
    minimumDates: String(settings.minimumDates),
    blindMinutes: String(settings.blindMinutes),
    singleMinutes: String(settings.singleMinutes),
    doubleMinutes: String(settings.doubleMinutes),
    meshMinutes: String(settings.meshMinutes),
    trackOnlyMinutes: String(settings.trackOnlyMinutes),
    expectedVersion: settings.version,
  };
}

function describeSavedLimits(limits: SchedulingLimits): string {
  return `shipping ${limits.shippingDays} days, window ${limits.windowDays} days, afternoon maximum ${limits.afternoonMaxMinutes} minutes, buffer ${limits.bufferMinutes} minutes, ${limits.minimumDates} minimum dates, blind ${limits.blindMinutes} minutes per opening, single curtain ${limits.singleMinutes} minutes per opening, double curtain ${limits.doubleMinutes} minutes per opening, mesh ${limits.meshMinutes} minutes per panel, and track-only ${limits.trackOnlyMinutes} minutes per opening`;
}

export function SchedulingLimitsForm({ initialSettings }: Props) {
  const hydrated = useSyncExternalStore(subscribeToHydration, () => true, () => false);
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
              `These scheduling settings are stale because another save completed first. The saved limits now use ${describeSavedLimits(result.current)}. Your entries were left unchanged; review them before saving again.`,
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

  function renderField(name: EditableField) {
    const isDuration = durationFields.includes(name as DurationField);
    return (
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
                min={isDuration ? 15 : undefined}
                max={isDuration ? 480 : undefined}
                step={isDuration ? 15 : 1}
                disabled={pending || !hydrated}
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
    );
  }

  return (
    <Form {...form}>
      <form onSubmit={submit} noValidate aria-busy={pending || !hydrated} className="space-y-5 rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold text-slate-900">Scheduling limits</h2>
          <p className="text-sm text-slate-600">
            These limits control customer installation date offers and can create follow-up tasks when no dates are available.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {limitFields.map(renderField)}
        </div>
        <div className="space-y-4 border-t border-slate-200 pt-4">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-slate-900">Duration rates</h3>
            <p className="text-sm text-slate-600">
              Estimated installation minutes for each opening or mesh panel. Existing confirmed bookings keep their saved duration.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {durationFields.map(renderField)}
          </div>
        </div>
        {saveError && <p role="alert" className="text-sm text-red-700">{saveError}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={pending || !hydrated || !dirty} className="min-h-11 bg-teal-600 hover:bg-teal-700">
            {pending ? "Saving…" : "Save limits"}
          </Button>
          <p role="status" className="text-sm text-slate-700" aria-live="polite">{saved && "Scheduling limits saved."}</p>
        </div>
      </form>
    </Form>
  );
}
