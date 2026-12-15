"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useController, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";

import { Label } from "@/components/ui/label";
import { CLOSURE_REASONS, FUNNEL_STAGES, type FunnelStage } from "@/lib/leads/funnel-types";
import { leadBulkStageOperationSchema } from "@/lib/validation/lead-batch";

const MOST_USED_STAGES = ["Not Qualified", "Activate Lead – Short Term"] as const satisfies readonly FunnelStage[];
const CLOSING_STAGES = new Set<FunnelStage>(["Lost", "Not Qualified"]);
const OTHER_STAGES = FUNNEL_STAGES.filter(stage => !(MOST_USED_STAGES as readonly FunnelStage[]).includes(stage));

type BulkStageFormInput = z.input<typeof leadBulkStageOperationSchema>;
type BulkStageOperation = z.output<typeof leadBulkStageOperationSchema>;

function operationForStage(stage: FunnelStage): BulkStageOperation | null {
  const parsed = leadBulkStageOperationSchema.safeParse({ kind: "stage", funnel_stage: stage });
  return parsed.success ? parsed.data : null;
}

export function StagePopover({ selectedCount, submitting, onApply }: {
  selectedCount: number;
  submitting: boolean;
  onApply: (operation: BulkStageOperation) => void;
}) {
  const [pendingStage, setPendingStage] = useState<Exclude<FunnelStage, "Won"> | null>(null);
  const reasonRef = useRef<HTMLSelectElement | null>(null);
  const fieldsId = useId();
  const form = useForm<BulkStageFormInput, unknown, BulkStageOperation>({
    resolver: zodResolver(leadBulkStageOperationSchema),
    defaultValues: {
      kind: "stage",
      funnel_stage: "Not Qualified",
      closure_reason: null,
      action_detail: null,
    },
  });
  const reason = useController({ control: form.control, name: "closure_reason" });
  const remark = useController({ control: form.control, name: "action_detail" });
  const reasonValue = typeof reason.field.value === "string" ? reason.field.value : "";
  const remarkValue = typeof remark.field.value === "string" ? remark.field.value : "";
  const reasonError = reason.fieldState.error?.message;
  const remarkError = remark.fieldState.error?.message;

  useEffect(() => {
    if (!pendingStage) return;
    form.reset({ kind: "stage", funnel_stage: pendingStage, closure_reason: null, action_detail: null });
    window.requestAnimationFrame(() => reasonRef.current?.focus());
  }, [form, pendingStage]);

  const pickStage = (stage: FunnelStage) => {
    if (stage === "Won" || submitting) return;
    if (CLOSING_STAGES.has(stage)) {
      setPendingStage(stage);
      return;
    }
    const operation = operationForStage(stage);
    if (operation) onApply(operation);
  };

  const submit = form.handleSubmit(values => {
    if (!submitting && pendingStage) onApply({ ...values, funnel_stage: pendingStage });
  });

  return <div
    id="lead-bulk-stage-popover"
    role="dialog"
    aria-label="Bulk update funnel stage"
    className="absolute bottom-full left-1/2 mb-3 max-h-[calc(100dvh-10rem)] w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 overflow-y-auto overscroll-contain rounded-xl border border-slate-200 bg-white p-2 pb-3 text-slate-800 shadow-xl sm:left-0 sm:translate-x-0"
  >
    {!pendingStage ? <div>
      <p className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-fuchsia-700">Most used</p>
      {MOST_USED_STAGES.map((stage, index) => <button
        key={stage}
        type="button"
        data-popover-focus={index === 0 ? true : undefined}
        disabled={submitting}
        onClick={() => pickStage(stage)}
        className="flex min-h-11 w-full items-center rounded-lg px-2 py-1.5 text-left font-medium hover:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50"
      >{stage}</button>)}
      <div className="my-1.5 border-t border-slate-100"/>
      <p className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">All stages</p>
      {OTHER_STAGES.map(stage => <button
        key={stage}
        type="button"
        disabled={stage === "Won" || submitting}
        onClick={() => pickStage(stage)}
        className="flex min-h-11 w-full items-center justify-between rounded-lg px-2 py-1 text-left hover:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-transparent"
      ><span>{stage}</span>{stage === "Won" && <span className="text-[10px] text-slate-400">one at a time</span>}</button>)}
    </div> : <div className="p-1">
      <p className="text-sm font-medium">Mark {selectedCount} {selectedCount === 1 ? "lead" : "leads"} as <span className="text-rose-600">{pendingStage}</span></p>
      <form onSubmit={submit}>
        <input type="hidden" value="stage" {...form.register("kind")}/>
        <input type="hidden" value={pendingStage} {...form.register("funnel_stage")}/>
        <div className="mt-2 grid gap-1">
          <Label htmlFor={`${fieldsId}-reason`} className="text-xs text-slate-500">Closure reason <span className="text-rose-500">(required)</span></Label>
          <select
            {...reason.field}
            id={`${fieldsId}-reason`}
            ref={element => {
              reason.field.ref(element);
              reasonRef.current = element;
            }}
            value={reasonValue}
            aria-required="true"
            aria-invalid={Boolean(reasonError)}
            aria-describedby={reasonError ? `${fieldsId}-reason-error` : undefined}
            data-popover-focus
            className="mt-1 h-11 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-100"
          >
            <option value="">Select reason</option>
            {CLOSURE_REASONS.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
          {reasonError && <p id={`${fieldsId}-reason-error`} className="text-xs text-destructive">{reasonError}</p>}
        </div>
        <div className="mt-3 grid gap-1">
          <Label htmlFor={`${fieldsId}-remark`} className="text-xs text-slate-500">Remark <span className="text-slate-400">(optional — fills only leads with no remark)</span></Label>
          <input
            {...remark.field}
            id={`${fieldsId}-remark`}
            value={remarkValue}
            aria-invalid={Boolean(remarkError)}
            aria-describedby={remarkError ? `${fieldsId}-remark-error` : undefined}
            placeholder="e.g. DQ — no response after 3 follow-ups"
            className="mt-1 h-11 min-h-11 w-full rounded-lg border border-slate-200 px-2 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-100"
          />
          {remarkError && <p id={`${fieldsId}-remark-error`} className="text-xs text-destructive">{remarkError}</p>}
        </div>
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" disabled={submitting} onClick={() => setPendingStage(null)} className="min-h-11 rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-slate-50 disabled:opacity-50">Back</button>
          <button type="submit" disabled={!reasonValue || submitting} className="min-h-11 rounded-lg bg-teal-600 px-3 py-1.5 font-medium text-white hover:bg-teal-700 disabled:opacity-40">Apply</button>
        </div>
      </form>
    </div>}
  </div>;
}
