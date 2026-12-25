import { formatSgdCents } from "@/lib/money";

type TeamPipelineValues = {
  preAppointmentCents: number;
  postAppointmentCents: number;
  totalCents: number;
};

export function TeamPipeline({ values }: { values: TeamPipelineValues }) {
  return <section aria-label="Team pipeline">
    <dl className="grid grid-cols-2 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm min-[761px]:grid-cols-3">
      <div className="px-3 py-1.5 min-[761px]:px-4 min-[761px]:py-2">
        <dt title="Active leads that have not attended an appointment yet" className="text-xs font-medium text-slate-500">Team pre-appointment</dt>
        <dd className="text-base font-bold tabular-nums text-slate-900 min-[761px]:text-xl">{formatSgdCents(values.preAppointmentCents)}</dd>
      </div>
      <div className="px-3 py-1.5 min-[761px]:px-4 min-[761px]:py-2 border-l border-slate-200">
        <dt className="text-xs font-medium text-slate-500">Team post-appointment</dt>
        <dd className="text-base font-bold tabular-nums text-slate-900 min-[761px]:text-xl">{formatSgdCents(values.postAppointmentCents)}</dd>
      </div>
      <div className="col-span-2 flex items-baseline justify-between gap-3 border-t border-slate-200 bg-teal-50/60 px-3 py-1.5 min-[761px]:col-span-1 min-[761px]:block min-[761px]:border-l min-[761px]:border-t-0 min-[761px]:px-4 min-[761px]:py-2">
        <dt className="text-xs font-medium text-slate-500">Team total pipeline</dt>
        <dd className="text-base font-bold tabular-nums text-teal-700 min-[761px]:text-xl">{formatSgdCents(values.totalCents)}</dd>
      </div>
    </dl>
    <p className="mt-1 text-xs text-slate-500">All active leads now · same on every tab, filter and month</p>
  </section>;
}
