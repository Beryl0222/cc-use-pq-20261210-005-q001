import { order } from "../rights/check.js";
import type { Decision, SegmentAttempt } from "./allocate.js";

export function deskSummary(screenings: readonly Decision[]) {
  const refusals = new Map<string, Set<string>>();
  const counts = { allocated: 0, refused: 0, received_later: 0 };
  const theme = { allocated: 0, refused: 0, incomplete: 0 };
  let themeSeen = false;
  const rooms = new Map<string, { screenings: number; minutes: number }>();
  for (const screening of screenings) {
    if (screening.theme) {
      themeSeen = true;
      if (screening.outcome === "incomplete") theme.incomplete++;
      else if (screening.outcome === "allocated") theme.allocated++;
      else if (screening.outcome === "refused") theme.refused++;
    }
    if (screening.outcome === "incomplete") continue;
    counts[screening.outcome]++;
    if (screening.outcome === "refused") {
      for (const attempt of screening.attempts) {
        const entries = refusals.get(attempt.code) ?? new Set<string>();
        entries.add(screening.id);
        refusals.set(attempt.code, entries);
      }
    } else if (screening.outcome === "allocated") {
      const chosen = screening.attempts.find(row => row.choice === screening.selected);
      if (!chosen || chosen.end === undefined) throw new Error("allocated result is missing its interval");
      const occupied = rooms.get(chosen.room) ?? { screenings: 0, minutes: 0 };
      occupied.screenings++;
      occupied.minutes += chosen.end - chosen.begin;
      rooms.set(chosen.room, occupied);
    }
  }
  const summary = {
    counts,
    affectedRequests: [...refusals].sort(([a], [b]) => order(a, b))
      .map(([code, requests]) => ({ code, requests: [...requests].sort(order) })),
    rooms: [...rooms].sort(([a], [b]) => order(a, b)).map(([room, occupancy]) => ({ room, ...occupancy })),
    ...(themeSeen ? { themes: theme } : {}),
  };
  return summary;
}

export interface LicenceUsageEvidence {
  position: number;
  film: string;
  edition: string;
  track: string;
  begin: number;
  end: number;
  holder: string;
  reference: string;
  version: number;
  allowance: number;
  used: number;
  origin: { file: string; delivery: string; partner: string; start: number; end: number; sha: string };
}

/**
 * The grants each film of a scheduled theme session actually consumed. This
 * is what lets the desk show, per segment, which licence was used and under
 * which filing.
 */
export function themeLicences(screenings: readonly Decision[]) {
  const rows: { request: string; licences: LicenceUsageEvidence[] }[] = [];
  for (const screening of screenings) {
    if (screening.outcome !== "allocated" || !screening.theme || !screening.segments) continue;
    const chosen = screening.candidates?.find(row => row.choice === screening.selected);
    const segments = chosen?.segments ?? screening.segments;
    const licences = segments.flatMap((segment: SegmentAttempt) => (segment.holders ?? [])
      .flatMap(row => row.selected ? [{
        position: segment.position, film: segment.film, edition: segment.edition, track: segment.track,
        begin: segment.begin, end: segment.end ?? segment.begin,
        holder: row.selected.holder, reference: row.selected.reference, version: row.selected.version,
        allowance: row.selected.allowance, used: row.selected.used, origin: row.selected.origin,
      }] : []));
    rows.push({ request: screening.id, licences });
  }
  return rows;
}
