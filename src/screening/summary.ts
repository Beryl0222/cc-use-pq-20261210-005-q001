import { order } from "../rights/check.js";
import type { Decision } from "./allocate.js";

function refusalCodes(decision: Decision): string[] {
  const codes = new Set<string>();
  for (const attempt of decision.attempts) {
    codes.add(attempt.code);
    // Name the segment that actually blocked a theme session, not the
    // segments that were placeable or never reached.
    for (const segment of attempt.segments ?? []) {
      if (segment.code !== "available" && segment.code !== "not_reached") codes.add(segment.code);
    }
  }
  return [...codes];
}

export function deskSummary(screenings: readonly Decision[]) {
  const refusals = new Map<string, Set<string>>();
  const counts: { allocated: number; refused: number; received_later: number; incomplete?: number } =
    { allocated: 0, refused: 0, received_later: 0 };
  const rooms = new Map<string, { screenings: number; minutes: number }>();
  for (const screening of screenings) {
    if (screening.outcome === "incomplete") counts.incomplete = (counts.incomplete ?? 0) + 1;
    else counts[screening.outcome]++;
    if (screening.outcome === "refused") {
      for (const code of refusalCodes(screening)) {
        const entries = refusals.get(code) ?? new Set<string>();
        entries.add(screening.id);
        refusals.set(code, entries);
      }
    } else if (screening.outcome === "allocated") {
      const chosen = screening.attempts.find(row => row.choice === screening.selected);
      if (!chosen || chosen.end === undefined) throw new Error("allocated result is missing its interval");
      const occupied = rooms.get(chosen.room) ?? { screenings: 0, minutes: 0 };
      // A theme session counts as one ticketed screening; its minutes include
      // the changeover gap reserved between its films.
      occupied.screenings++;
      occupied.minutes += chosen.end - chosen.begin;
      rooms.set(chosen.room, occupied);
    }
  }
  return {
    counts,
    affectedRequests: [...refusals].sort(([a], [b]) => order(a, b))
      .map(([code, requests]) => ({ code, requests: [...requests].sort(order) })),
    rooms: [...rooms].sort(([a], [b]) => order(a, b)).map(([room, occupancy]) => ({ room, ...occupancy })),
  };
}
