"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useState, useTransition } from "react";
import { useForm, useWatch } from "react-hook-form";

import { Button } from "@/components/ui/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { saveInstallationBookingSettings } from "@/lib/actions/installation-settings";
import { earliestCustomerInstallationNoticeDate } from "@/lib/fulfilment/installation-notice-date";
import {
  customerInstallationNoticeDaysSchema,
  installationBookingSettingsSchema,
  type InstallationBookingSettingsFormInput,
  type InstallationBookingSettingsInput,
} from "@/lib/fulfilment/installation-notice-validation";
import { todayInSingapore, toSgDate, type SgDate } from "@/lib/leads/sg-date";

const previewDateFormat = new Intl.DateTimeFormat("en-SG", {
  dateStyle: "full",
  timeZone: "Asia/Singapore",
});

function msUntilNextSingaporeMidnight(): number {
  const now = new Date();
  const [year, month, day] = toSgDate(now).split("-").map(Number);
  return Math.max(1, Date.UTC(year, month - 1, day, 16) - now.getTime());
}

type Props = {
  initialSettings: InstallationBookingSettingsInput;
  singaporeToday: SgDate;
};

export function InstallationBookingSettingsForm({ initialSettings, singaporeToday }: Props) {
  const [pending, startTransition] = useTransition();
  const [savedDays, setSavedDays] = useState(initialSettings.customerNoticeDays);
  const [previewToday, setPreviewToday] = useState(singaporeToday);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    function refreshPreviewToday() {
      setPreviewToday(todayInSingapore());
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "visible") refreshPreviewToday();
    }

    let midnightTimeout: ReturnType<typeof setTimeout>;
    function scheduleMidnightRefresh() {
      midnightTimeout = setTimeout(() => {
        refreshPreviewToday();
        scheduleMidnightRefresh();
      }, msUntilNextSingaporeMidnight());
    }

    window.addEventListener("focus", refreshPreviewToday);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    scheduleMidnightRefresh();

    return () => {
      window.removeEventListener("focus", refreshPreviewToday);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      clearTimeout(midnightTimeout);
    };
  }, []);

  const form = useForm<
    InstallationBookingSettingsFormInput,
    unknown,
    InstallationBookingSettingsInput
  >({
    resolver: zodResolver(installationBookingSettingsSchema),
    defaultValues: {
      ...initialSettings,
      customerNoticeDays: String(initialSettings.customerNoticeDays),
    },
  });
  const draft = useWatch({ control: form.control, name: "customerNoticeDays" });
  const dirty = draft !== String(savedDays);
  const notice = customerInstallationNoticeDaysSchema.safeParse(draft);
  const earliestDate = notice.success
    ? earliestCustomerInstallationNoticeDate(previewToday, notice.data)
    : null;
  const dateLabel = earliestDate
    ? previewDateFormat.format(new Date(earliestDate + "T00:00:00Z"))
    : null;

  const submit = form.handleSubmit((values) => {
    setSaved(false);
    setSaveError(null);
    startTransition(async () => {
      try {
        // Accept a limits-only save without losing the notice draft or
        // overwriting a changed notice before the admin reviews the conflict.
        const expectedVersion = initialSettings.customerNoticeDays === savedDays
          ? Math.max(values.expectedVersion, initialSettings.expectedVersion)
          : values.expectedVersion;
        const result = await saveInstallationBookingSettings({ ...values, expectedVersion });
        if (!result.ok) {
          if (result.currentVersion !== undefined && result.currentCustomerNoticeDays !== undefined) {
            form.setValue("expectedVersion", result.currentVersion);
            setSavedDays(result.currentCustomerNoticeDays);
            setSaveError(result.currentCustomerNoticeDays === savedDays
              ? "Installation settings changed elsewhere. Review your entry before saving again."
              : `The saved notice changed to ${result.currentCustomerNoticeDays} calendar days. Review your entry before saving again.`);
          } else {
            setSaveError(result.error);
          }
          return;
        }
        form.reset({
          customerNoticeDays: String(result.customerNoticeDays),
          expectedVersion: result.version,
        });
        setSavedDays(result.customerNoticeDays);
        setPreviewToday(todayInSingapore());
        setSaved(true);
      } catch {
        setSaveError("Could not save installation booking settings. Try again.");
      }
    });
  });

  return (
    <Form {...form}>
      <form onSubmit={submit} noValidate className="space-y-5 rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
        <div className="grid gap-4 sm:grid-cols-2 sm:items-start">
          <FormField
            control={form.control}
            name="customerNoticeDays"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Minimum customer notice (days)</FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    type="number"
                    inputMode="numeric"
                    disabled={pending}
                    className="min-h-11"
                    onChange={(event) => {
                      field.onChange(event);
                      setPreviewToday(todayInSingapore());
                      setSaved(false);
                    }}
                  />
                </FormControl>
                <FormDescription>
                  Enter 0 to 365 full calendar days. With 0 days, the earliest date is tomorrow.
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
          <div className="space-y-1 rounded-lg bg-slate-50 p-3 text-sm" aria-live="polite">
            <p className="font-medium text-slate-900">Earliest date by notice</p>
            <p className="text-slate-700">
              {earliestDate ? <time dateTime={earliestDate}>{dateLabel}</time> : "Enter a valid notice to see a date."}
            </p>
            <p className="text-slate-600">{dirty ? "Unsaved preview" : "Saved setting"} · Singapore time</p>
            <p className="text-slate-600">Customers can book weekdays with crew availability. Delivery may require a later date.</p>
          </div>
        </div>
        <p className="text-sm text-slate-600">
          Customers will need to contact the team to change an appointment once it falls inside the notice period.
        </p>
        {saveError && <p role="alert" className="text-sm text-red-700">{saveError}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={pending || !dirty} className="min-h-11 bg-teal-600 hover:bg-teal-700">
            {pending ? "Saving…" : "Save settings"}
          </Button>
          <p role="status" className="text-sm text-slate-700">{saved && "Settings saved."}</p>
        </div>
      </form>
    </Form>
  );
}
