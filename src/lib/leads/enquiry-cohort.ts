import { financialEnquiryKey } from "./financial-values";

// Enquiry cohort rule: each live lead contributes one enquiry for every cycle
// 1..N that can be dated. A reopened cycle starts at its reopened marker.
// Remaining cycles are partitioned into merge blocks; each block's activity
// origin starts at its owner's first_initiated_at, and other candidate cycles
// are repair-made past cycles dated by their earliest non-draft job. Cycles
// with neither basis are omitted. Won is the current state for the current
// cycle; for past cycles the closing marker is authoritative, falling back to
// the cycle's latest stage event and then to a non-draft order-stage job.

export type EnquiryBasis = "initiated" | "reopened" | "repair_job";

export type EnquiryCohortLiveLead = {
  id: string;
  cycle: number | null;
  first_initiated_at: Date | string | null;
  funnel_stage: string;
  lead_status: string;
};

export type EnquiryCohortMergedLead = {
  id: string;
  merged_into_lead_id: string | null;
  merged_at: Date | string | null;
  created_at: Date | string;
  cycle: number | null;
  first_initiated_at: Date | string | null;
};

export type EnquiryCohortMarker = {
  lead_id: string;
  cycle: number | null;
  kind: string;
  from_stage: string | null;
  changed_at: Date | string;
};

export type EnquiryCohortActivityCycle = {
  lead_id: string;
  cycle: number | null;
};

export type EnquiryCohortJobCycle = {
  lead_id: string;
  cycle: number | null;
  earliest_created_at: Date | string | null;
  has_order_stage: boolean;
};

export type EnquiryCohortLatestStage = {
  lead_id: string;
  cycle: number | null;
  to_stage: string | null;
};

export type EnquiryCohortInput = {
  liveLeads: readonly EnquiryCohortLiveLead[];
  mergedLeads: readonly EnquiryCohortMergedLead[];
  markers: readonly EnquiryCohortMarker[];
  activityCycles: readonly EnquiryCohortActivityCycle[];
  jobCycles: readonly EnquiryCohortJobCycle[];
  latestStageEvents: readonly EnquiryCohortLatestStage[];
};

export type ResolvedEnquiry = {
  leadId: string;
  cycle: number;
  startedAt: Date;
  basis: EnquiryBasis;
  won: boolean;
};

const cycleNumber = (cycle: number | null | undefined) => cycle ?? 1;
const enquiryKey = (leadId: string, cycle: number | null | undefined) => financialEnquiryKey(leadId, cycleNumber(cycle));
const instant = (value: Date | string | null | undefined) => value == null ? Number.NaN : new Date(value).getTime();
const validDate = (value: Date | string | null | undefined) => {
  const at = instant(value);
  return Number.isFinite(at) ? new Date(at) : null;
};

type Marker = EnquiryCohortMarker & { normalizedCycle: number };
type Owner = Pick<EnquiryCohortLiveLead, "first_initiated_at">;
type Block = { start: number; end: number; owner: Owner | null };

function compareMarkers(a: Marker, b: Marker) {
  return a.normalizedCycle - b.normalizedCycle || instant(a.changed_at) - instant(b.changed_at);
}

function compareMergedLeads(a: EnquiryCohortMergedLead, b: EnquiryCohortMergedLead) {
  const byCreated = instant(a.created_at) - instant(b.created_at);
  return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
}

function finalSurvivorId(lead: EnquiryCohortMergedLead, mergedById: ReadonlyMap<string, EnquiryCohortMergedLead>) {
  let current = lead.merged_into_lead_id;
  const seen = new Set([lead.id]);
  while (current && !seen.has(current)) {
    const mergedLead = mergedById.get(current);
    if (!mergedLead) return current;
    seen.add(current);
    current = mergedLead.merged_into_lead_id;
  }
  return null;
}

function indexByKey<Row extends { lead_id: string; cycle: number | null }>(rows: readonly Row[]) {
  const byKey = new Map<string, Row>();
  for (const row of rows) byKey.set(enquiryKey(row.lead_id, row.cycle), row);
  return byKey;
}

function indexJobCycles(rows: readonly EnquiryCohortJobCycle[]) {
  const byKey = new Map<string, EnquiryCohortJobCycle>();
  for (const row of rows) {
    const key = enquiryKey(row.lead_id, row.cycle);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...row });
      continue;
    }
    const rowAt = instant(row.earliest_created_at);
    const existingAt = instant(existing.earliest_created_at);
    byKey.set(key, {
      ...existing,
      earliest_created_at: Number.isFinite(rowAt) && (!Number.isFinite(existingAt) || rowAt < existingAt) ? row.earliest_created_at : existing.earliest_created_at,
      has_order_stage: existing.has_order_stage || row.has_order_stage,
    });
  }
  return byKey;
}

export function resolveEnquiryCohort(input: EnquiryCohortInput): ResolvedEnquiry[] {
  const mergedById = new Map(input.mergedLeads.map(lead => [lead.id, lead]));
  const activityKeys = new Set(input.activityCycles.map(row => enquiryKey(row.lead_id, row.cycle)));
  const jobsByKey = indexJobCycles(input.jobCycles);
  const latestStageByKey = indexByKey(input.latestStageEvents);
  const markersByLead = new Map<string, Marker[]>();
  for (const marker of input.markers) {
    const row = { ...marker, normalizedCycle: cycleNumber(marker.cycle) };
    const rows = markersByLead.get(marker.lead_id) ?? [];
    rows.push(row);
    markersByLead.set(marker.lead_id, rows);
  }

  const resolved: ResolvedEnquiry[] = [];
  for (const liveLead of input.liveLeads) {
    const currentCycle = cycleNumber(liveLead.cycle);
    const markers = (markersByLead.get(liveLead.id) ?? [])
      .filter(marker => marker.normalizedCycle >= 1 && marker.normalizedCycle <= currentCycle)
      .sort(compareMarkers);
    const reopenedMarkers = markers.filter(marker => marker.kind === "reopened");
    const mergedMarkers = markers.filter(marker => marker.kind === "merged");
    const reopenedByCycle = new Map<number, Marker>();
    const mergedByCycle = new Map<number, Marker>();
    for (const marker of reopenedMarkers) {
      const existing = reopenedByCycle.get(marker.normalizedCycle);
      if (!existing || instant(marker.changed_at) < instant(existing.changed_at)) reopenedByCycle.set(marker.normalizedCycle, marker);
    }
    for (const marker of mergedMarkers) {
      const existing = mergedByCycle.get(marker.normalizedCycle);
      if (!existing || instant(marker.changed_at) < instant(existing.changed_at)) mergedByCycle.set(marker.normalizedCycle, marker);
    }

    const losersByMergeInstant = new Map<number, EnquiryCohortMergedLead[]>();
    for (const loser of input.mergedLeads) {
      if (finalSurvivorId(loser, mergedById) !== liveLead.id) continue;
      const mergedAt = instant(loser.merged_at);
      if (!Number.isFinite(mergedAt)) continue;
      const rows = losersByMergeInstant.get(mergedAt) ?? [];
      rows.push(loser);
      losersByMergeInstant.set(mergedAt, rows);
    }
    const markersByMergeInstant = new Map<number, Marker[]>();
    for (const marker of mergedMarkers) {
      const changedAt = instant(marker.changed_at);
      if (!Number.isFinite(changedAt)) continue;
      const rows = markersByMergeInstant.get(changedAt) ?? [];
      rows.push(marker);
      markersByMergeInstant.set(changedAt, rows);
    }
    const ownerByMarker = new Map<Marker, EnquiryCohortMergedLead>();
    for (const [mergedAt, instantMarkers] of markersByMergeInstant) {
      const losers = (losersByMergeInstant.get(mergedAt) ?? []).sort(compareMergedLeads);
      instantMarkers.sort(compareMarkers).forEach((marker, index) => {
        const loser = losers[index];
        if (loser) ownerByMarker.set(marker, loser);
      });
    }

    const blocks: Block[] = [];
    let previousEnd = 0;
    for (const marker of mergedMarkers) {
      blocks.push({ start: previousEnd + 1, end: marker.normalizedCycle, owner: ownerByMarker.get(marker) ?? null });
      previousEnd = marker.normalizedCycle;
    }
    blocks.push({ start: previousEnd + 1, end: currentCycle, owner: liveLead });

    const starts = new Map<number, { startedAt: Date; basis: EnquiryBasis }>();
    for (const marker of reopenedByCycle.values()) {
      const startedAt = validDate(marker.changed_at);
      if (startedAt) starts.set(marker.normalizedCycle, { startedAt, basis: "reopened" });
    }

    for (const block of blocks) {
      const candidates: number[] = [];
      for (let cycle = Math.max(1, block.start); cycle <= Math.min(currentCycle, block.end); cycle++) {
        if (!reopenedByCycle.has(cycle)) candidates.push(cycle);
      }
      const origin = candidates.find(cycle => activityKeys.has(enquiryKey(liveLead.id, cycle))) ?? candidates[0];
      const ownerStartedAt = validDate(block.owner?.first_initiated_at);
      for (const cycle of candidates) {
        if (cycle === origin && ownerStartedAt) {
          starts.set(cycle, { startedAt: ownerStartedAt, basis: "initiated" });
          continue;
        }
        const job = jobsByKey.get(enquiryKey(liveLead.id, cycle));
        const startedAt = validDate(job?.earliest_created_at);
        if (startedAt) starts.set(cycle, { startedAt, basis: "repair_job" });
      }
    }

    for (let cycle = 1; cycle <= currentCycle; cycle++) {
      const start = starts.get(cycle);
      if (!start) continue;
      let won: boolean;
      if (cycle === currentCycle) {
        won = liveLead.funnel_stage === "Won" || liveLead.lead_status === "Closed – Won";
      } else {
        const closingMarker = reopenedByCycle.get(cycle + 1) ?? mergedByCycle.get(cycle);
        if (closingMarker) {
          won = closingMarker.from_stage === "Won";
        } else if (latestStageByKey.get(enquiryKey(liveLead.id, cycle))?.to_stage === "Won") {
          won = true;
        } else {
          won = jobsByKey.get(enquiryKey(liveLead.id, cycle))?.has_order_stage === true;
        }
      }
      resolved.push({ leadId: liveLead.id, cycle, startedAt: start.startedAt, basis: start.basis, won });
    }
  }
  return resolved;
}
