"use client";

import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";

import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { addDays, todayInSingapore, type SgDate } from "@/lib/leads/sg-date";
import { leadBulkNextDateOperationSchema, type LeadBulkOperation } from "@/lib/validation/lead-batch";

type BulkNextDateOperation = Extract<LeadBulkOperation, { kind: "next_action_date" }>;

/** Strictly the next Monday: on a Monday itself, the answer is seven days later. */
export function strictlyNextMonday(today: SgDate): SgDate {
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const days = (8 - weekday) % 7 || 7;
  return addDays(today, days);
}

export function nextActionQuickDates(today: SgDate = todayInSingapore()): { key: string; label: string; value: SgDate }[] {
  return [
    { key: "tomorrow", label: "Tomorrow", value: addDays(today, 1) },
    { key: "3days", label: "In 3 days", value: addDays(today, 3) },
    { key: "nextmon", label: "Next Monday", value: strictlyNextMonday(today) },
  ];
}

export function formatSgDateShort(date: SgDate): string {
  return new Intl.DateTimeFormat("en-SG", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "Asia/Singapore",
  }).format(new Date(`${date}T12:00:00Z`));
}

export function DatePopover({ submitting, onApply }: {
  submitting: boolean;
  onApply: (operation: BulkNextDateOperation) => void;
}) {
  const quickDates = nextActionQuickDates();
  const form = useForm<BulkNextDateOperation>({
    resolver: zodResolver(leadBulkNextDateOperationSchema),
    defaultValues: { kind: "next_action_date", next_action_date: todayInSingapore() },
  });
  const submit = form.handleSubmit(values => {
    if (!submitting) onApply(values);
  });
  const applyQuickDate = (date: SgDate) => {
    if (submitting) return;
    form.setValue("next_action_date", date);
    void submit();
  };

  return <div
    id="lead-bulk-date-popover"
    role="dialog"
    aria-label="Bulk update next action date"
    className="absolute bottom-full left-1/2 mb-3 max-h-[calc(100dvh-10rem)] w-[min(16rem,calc(100vw-2rem))] -translate-x-1/2 overflow-y-auto overscroll-contain rounded-xl border border-slate-200 bg-white p-3 pb-4 text-slate-800 shadow-xl sm:left-0 sm:translate-x-0"
  >
    <p className="pb-2 text-xs text-slate-500">Next action date</p>
    <Form {...form}>
      <form onSubmit={submit}>
        <input type="hidden" value="next_action_date" {...form.register("kind")}/>
        <div className="grid gap-1.5">
          {quickDates.map((item, index) => <button
            key={item.key}
            type="button"
            data-popover-focus={index === 0 ? true : undefined}
            disabled={submitting}
            onClick={() => applyQuickDate(item.value)}
            className="flex min-h-11 items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-left hover:border-teal-400 hover:bg-teal-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50"
          ><span className="font-medium">{item.label}</span><span className="text-xs text-slate-500">{formatSgDateShort(item.value)}</span></button>)}
        </div>
        <FormField
          control={form.control}
          name="next_action_date"
          render={({ field }) => <FormItem className="mt-3 gap-1">
            <FormLabel className="text-xs text-slate-500">Or pick a date</FormLabel>
            <FormControl>
              <input
                {...field}
                value={field.value ?? ""}
                type="date"
                disabled={submitting}
                onKeyDown={event => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
                className="mt-1 h-11 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-100"
              />
            </FormControl>
            <FormMessage className="text-xs"/>
          </FormItem>}
        />
        <div className="mt-3 flex justify-end">
          <button type="submit" disabled={submitting} className="min-h-11 rounded-lg bg-teal-600 px-3 py-1.5 font-medium text-white hover:bg-teal-700 disabled:opacity-40">Apply</button>
        </div>
      </form>
    </Form>
  </div>;
}
