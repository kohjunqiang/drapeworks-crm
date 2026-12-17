import type { Selectable } from "kysely";

import type { Windows } from "@/lib/db/schema";
import { addDays, toSgDate } from "@/lib/leads/sg-date";
import { usableFreightNumber } from "@/lib/logistics/freight";

export type Session = "am" | "pm";
export type Slot = { date: string; session: Session };
export type Job = Slot & { minutes: number };
export type Work = {
  minutes: number;
  summary: string;
  route: "crew" | "jason" | "none";
};

export type DurationRates = {
  blindMinutes: number;
  singleMinutes: number;
  doubleMinutes: number;
  meshMinutes: number;
  trackOnlyMinutes: number;
};

export type Rules = DurationRates & {
  shippingDays: number;
  windowDays: number;
  afternoonMaxMinutes: number;
  bufferMinutes: number;
  minimumDates: number;
};

export const defaults: Rules = {
  shippingDays: 7,
  windowDays: 14,
  afternoonMaxMinutes: 120,
  bufferMinutes: 60,
  minimumDates: 2,
  blindMinutes: 30,
  singleMinutes: 45,
  doubleMinutes: 45,
  meshMinutes: 60,
  trackOnlyMinutes: 45,
};

type InstallationWindow = Pick<
  Selectable<Windows>,
  | "no_installation"
  | "blind_type_id"
  | "track_only"
  | "track_kind"
  | "day_track_required"
  | "night_track_required"
  | "day_curtain_type_id"
  | "night_curtain_type_id"
>;

function countLabel(count: number, singular: string, plural: string): string | null {
  if (count === 0) return null;
  return `${count} ${count === 1 ? singular : plural}`;
}

export function estimate(
  windows: InstallationWindow[],
  meshCount: number,
  rates: DurationRates = defaults,
): Work {
  let blinds = 0;
  const curtains = { single: 0, double: 0 };
  const tracks = { single: 0, double: 0, other: 0 };
  let newCurtainTracks = false;

  for (const window of windows) {
    if (window.no_installation) continue;
    if (window.blind_type_id) {
      blinds += 1;
    } else if (window.track_only) {
      const kind = window.track_kind;
      tracks[kind === "single" || kind === "double" ? kind : "other"] += 1;
    } else if (window.day_curtain_type_id || window.night_curtain_type_id) {
      const kind = window.day_curtain_type_id && window.night_curtain_type_id ? "double" : "single";
      curtains[kind] += 1;
      newCurtainTracks ||= Boolean(
        (window.day_curtain_type_id && window.day_track_required) ||
        (window.night_curtain_type_id && window.night_track_required),
      );
    }
  }

  const trackOpenings = tracks.single + tracks.double + tracks.other;
  const minutes = blinds * rates.blindMinutes +
    curtains.single * rates.singleMinutes +
    curtains.double * rates.doubleMinutes +
    meshCount * rates.meshMinutes +
    trackOpenings * rates.trackOnlyMinutes;
  if (minutes === 0) {
    return { minutes, summary: "No installation required", route: "none" };
  }

  const summary = [
    countLabel(blinds, "blind", "blinds"),
    countLabel(curtains.double, "double curtain", "double curtains"),
    countLabel(curtains.single, "single curtain", "single curtains"),
    countLabel(tracks.double, "double track", "double tracks"),
    countLabel(tracks.single, "single track", "single tracks"),
    countLabel(tracks.other, "track-only opening", "track-only openings"),
    countLabel(meshCount, "mesh panel", "mesh panels"),
  ].filter(Boolean).join(" · ");
  const route = blinds > 0 || trackOpenings > 0 || meshCount > 0 || newCurtainTracks
    ? "crew"
    : "jason";

  return { minutes, summary, route };
}

// The latest morning arrival is 11:30 and the afternoon starts at 14:00.
const MINUTES_BETWEEN_SESSIONS = 150;

export function fits(slot: Slot, minutes: number, jobs: Job[], rules: Rules): boolean {
  if (!Number.isInteger(minutes) || minutes <= 0) return false;
  if (slot.session === "pm" && minutes > rules.afternoonMaxMinutes) return false;

  return jobs.every((job) => {
    if (job.date !== slot.date) return true;
    if (job.session === slot.session) return false;
    const morningMinutes = slot.session === "am" ? minutes : job.minutes;
    return morningMinutes + rules.bufferMinutes <= MINUTES_BETWEEN_SESSIONS;
  });
}

function isWeekday(date: string): boolean {
  const parsed = new Date(date + "T00:00:00Z");
  const day = parsed.getUTCDay();
  return day >= 1 && day <= 5 && parsed.toISOString().slice(0, 10) === date;
}

export function offer(start: string, minutes: number, available: Slot[], jobs: Job[], rules: Rules): Slot[] {
  const end = addDays(start, rules.windowDays);
  const candidates = new Map<string, Slot>();

  for (const slot of available) {
    if (slot.date >= start && slot.date < end && isWeekday(slot.date) && fits(slot, minutes, jobs, rules)) {
      candidates.set(`${slot.date}:${slot.session}`, slot);
    }
  }

  return [...candidates.values()].sort((left, right) =>
    left.date.localeCompare(right.date) || left.session.localeCompare(right.session),
  );
}

type Shipment = {
  not_needed: boolean;
  overseas_freight_number: string | null;
  overseas_freight_assigned_at: Date | null;
};

export function shippingMinimum(shipments: Shipment[], shippingDays: number): string | null {
  let latest: Date | null = null;

  for (const shipment of shipments) {
    if (shipment.not_needed) continue;
    const assignedAt = shipment.overseas_freight_assigned_at;
    if (
      !usableFreightNumber(shipment.overseas_freight_number) ||
      !assignedAt ||
      !Number.isFinite(assignedAt.getTime())
    ) return null;

    if (!latest || assignedAt > latest) latest = assignedAt;
  }

  return latest ? addDays(toSgDate(latest), shippingDays) : null;
}
