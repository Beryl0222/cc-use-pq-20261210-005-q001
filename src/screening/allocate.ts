import { intersects, type Interval, type Policy } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import type { Registry } from "../rights/register.js";
import { LicenceDesk, type HolderResult, type HoldEvidence } from "./licences.js";
import { requestOrder, resolveFilmSlot, resolveSlot, themeRequest, type Booking, type Option,
  type Programme, type Segment, type SingleRequest, type ThemeRequest } from "./requests.js";

interface Occupancy extends Interval {
  id: string;
  kind: "existing" | "allocated";
}

export interface Attempt {
  choice: string;
  room: string;
  begin: number;
  end?: number;
  code: string;
  holds?: HoldEvidence[];
  holders?: HolderResult[];
  conflicts?: Occupancy[];
}

/** One film's place in a theme candidate, including its own changeover tail. */
export interface SegmentAttempt {
  position: number;
  film: string;
  edition: string;
  track: string;
  use: string;
  seats: number;
  begin: number;
  end?: number;
  /** End of this segment plus the session changeover that follows it. */
  cleared?: number;
  code: string;
  holds?: HoldEvidence[];
  holders?: HolderResult[];
  conflicts?: Occupancy[];
}

export interface Decision {
  id: string;
  film: string;
  edition: string;
  track: string;
  outcome: "allocated" | "refused" | "received_later" | "incomplete";
  selected?: string;
  attempts: Attempt[];
  /** Present only for theme sessions; segment order follows the programme. */
  theme?: true;
  title?: string;
  expected?: number;
  missing?: number[];
  sourceIds?: string[];
  changeover?: { minutes: number; note: string };
  segments?: SegmentAttempt[];
  /** Every candidate remains visible with all of its segment checks. */
  candidates?: ThemeCandidate[];
}

export interface ThemeCandidate {
  choice: string;
  room: string;
  begin: number;
  end?: number;
  code: string;
  segments: SegmentAttempt[];
}

class Occupied {
  private readonly rooms = new Map<string, Occupancy[]>();

  constructor(bookings: readonly Booking[]) {
    for (const booking of bookings) {
      this.add(booking.room, { id: booking.id, kind: "existing", begin: booking.begin, end: booking.end });
    }
  }

  add(room: string, visit: Occupancy) {
    const list = this.rooms.get(room) ?? [];
    list.push(visit);
    this.rooms.set(room, list);
  }

  conflicts(room: string, visit: Interval) {
    return (this.rooms.get(room) ?? []).filter(row => intersects(row, visit))
      .sort((a, b) => a.begin - b.begin || a.end - b.end || order(a.kind, b.kind) || order(a.id, b.id));
  }
}

function inspect(policy: Policy, occupied: Occupied, desk: LicenceDesk, request: SingleRequest, option: Option): Attempt {
  const base = { choice: option.id, room: option.room, begin: option.start };
  const result = resolveSlot(policy, request, option);
  if (!result.ok) return { ...base, code: result.code };
  const slot = result.slot;
  const conflicts = occupied.conflicts(slot.room.id, slot);
  const { holds, holders } = desk.inspect(request.film, request.edition, request.track, request.use,
    request.seats, slot.room.district, slot);
  const code = conflicts.length ? "room_busy" : holds.length ? "held" :
    holders.some(row => row.reason !== "covered") ? "rights_missing" : "available";
  return { ...base, end: slot.end, code, conflicts, holds, holders };
}

/**
 * Evaluate every segment of one theme candidate without touching the
 * occupancy map or the licence counters. The candidate is only committed by
 * the caller once this returns an `available` result, so a later failure can
 * never leave a partially used allowance behind.
 */
function inspectTheme(policy: Policy, occupied: Occupied, desk: LicenceDesk, request: ThemeRequest,
  option: Option, plannedSegments: readonly Segment[] = request.segments): ThemeCandidate {
  const segments: SegmentAttempt[] = [];
  const base = { choice: option.id, room: option.room, begin: option.start };
  const fail = (code: string, end?: number): ThemeCandidate => ({
    ...base, ...(end === undefined ? {} : { end }), code, segments });
  let cursor = option.start;
  const count = plannedSegments.length;
  const planned = new Map<string, number>();
  for (let index = 0; index < count; index++) {
    const segment = plannedSegments[index];
    const result = resolveFilmSlot(policy, segment.film, segment.edition, segment.track, segment.seats,
      option.room, cursor, segment.window);
    if (!result.ok) {
      segments.push({ position: segment.position, film: segment.film, edition: segment.edition,
        track: segment.track, use: segment.use, seats: segment.seats, begin: cursor, code: result.code });
      return fail("segment_" + result.code);
    }
    const slot = result.slot;
    // Changeover only happens *between* films: the session ends when its last
    // film ends, so a following screening may begin at exactly that minute.
    const cleared = index + 1 < count ? slot.end + request.changeover.minutes : slot.end;
    // The segment's reserved run includes its outgoing changeover, so a
    // booking hiding in a gap is reported against the film it displaces and
    // an overlapping session is caught here rather than by a second pass.
    const conflicts = occupied.conflicts(slot.room.id, { begin: slot.begin, end: cleared });
    // Reserve the grants chosen by earlier segments of this same session so
    // two films cannot both count on the last remaining use.
    const { holds, holders } = desk.inspect(segment.film, segment.edition, segment.track, segment.use,
      segment.seats, slot.room.district, slot, planned);
    for (const row of holders) {
      if (row.selected) planned.set(row.selected.reference, (planned.get(row.selected.reference) ?? 0) + 1);
    }
    const code = conflicts.length ? "room_busy" : holds.length ? "held" :
      holders.some(row => row.reason !== "covered") ? "rights_missing" : "available";
    segments.push({ position: segment.position, film: segment.film, edition: segment.edition,
      track: segment.track, use: segment.use, seats: segment.seats, begin: slot.begin, end: slot.end,
      cleared, code, conflicts, holds, holders });
    if (code !== "available") return fail(code, cleared);
    cursor = cleared;
  }
  const last = segments[segments.length - 1];
  const end = last?.cleared ?? option.start;
  return { ...base, end, code: "available", segments };
}

function commitTheme(desk: LicenceDesk, candidate: ThemeCandidate) {
  const segments = candidate.segments;
  if (segments.some(segment => !segment.holders)) {
    throw new Error("incomplete approved theme segment");
  }
  // Walk the approved segments in programme order and check each selection
  // against the counter as it stood when that segment was inspected. This is
  // what lets two films legitimately share one grant, while still refusing a
  // plan that would exceed an allowance between inspection and commitment.
  const settled = new Map<string, number>();
  for (const segment of segments) {
    for (const row of segment.holders!) {
      const selected = row.selected;
      if (!selected) throw new Error("incomplete approved theme segment");
      const base = desk.count(selected.reference);
      const already = settled.get(selected.reference) ?? 0;
      if (selected.used !== base + already || selected.used >= selected.allowance) {
        throw new Error("licence accounting changed before commitment");
      }
      settled.set(selected.reference, already + 1);
    }
  }
  for (const [ref, count] of settled) desk.setUsed(ref, desk.count(ref) + count);
}

export function allocate(policy: Policy, programme: Programme, registry: Registry, cutoff: number) {
  const occupied = new Occupied(programme.bookings);
  const desk = new LicenceDesk(registry);
  const decisions: Decision[] = [];
  for (const request of programme.requests.slice().sort(requestOrder)) {
    if (themeRequest(request)) {
      decisions.push(allocateTheme(policy, occupied, desk, request, cutoff));
      continue;
    }
    const decision: Decision = { id: request.id, film: request.film, edition: request.edition,
      track: request.track, outcome: "refused", attempts: [] };
    decisions.push(decision);
    if (request.received > cutoff) {
      decision.outcome = "received_later";
      continue;
    }
    for (const option of request.choices) {
      const attempt = inspect(policy, occupied, desk, request, option);
      decision.attempts.push(attempt);
      if (attempt.code !== "available") continue;
      if (!attempt.holders || attempt.end === undefined) throw new Error("incomplete approved option");
      desk.commit(attempt.holders);
      occupied.add(attempt.room, { id: request.id, kind: "allocated", begin: attempt.begin, end: attempt.end });
      decision.outcome = "allocated";
      decision.selected = option.id;
      break;
    }
  }
  return { decisions, usage: desk.usage() };
}

function allocateTheme(policy: Policy, occupied: Occupied, desk: LicenceDesk, request: ThemeRequest,
  cutoff: number): Decision {
  // Apply the receipt cutoff at segment granularity: a segment filed after the
  // historical minute is simply not part of that view. The group is then
  // missing that position and stays pending rather than shrinking.
  const visible = request.segments.filter(segment => segment.received <= cutoff);
  const positions = new Set(visible.map(segment => segment.position));
  const missing = Array.from({ length: request.expected }, (_, index) => index + 1)
    .filter(position => !positions.has(position));
  const decision: Decision = {
    id: request.id,
    film: visible[0]?.film ?? "",
    edition: visible[0]?.edition ?? "",
    track: visible[0]?.track ?? "",
    outcome: "refused",
    attempts: [],
    theme: true,
    title: request.title,
    expected: request.expected,
    missing,
    sourceIds: request.sourceIds.slice(),
    changeover: { ...request.changeover },
    segments: [],
    candidates: [],
  };
  if (!visible.length) {
    decision.outcome = "received_later";
    return decision;
  }
  // A group that is still short a declared segment stays in the received
  // state: it is never scheduled as if the received film were a normal
  // single-film request, and it consumes neither room nor allowance.
  if (missing.length) {
    decision.outcome = "incomplete";
    return decision;
  }
  for (const option of request.choices) {
    const candidate = inspectTheme(policy, occupied, desk, request, option, visible);
    decision.candidates!.push(candidate);
    const legacy: Attempt = { choice: candidate.choice, room: candidate.room, begin: candidate.begin,
      code: candidate.code, ...(candidate.end === undefined ? {} : { end: candidate.end }) };
    const failed = candidate.segments.find(row => row.code !== "available");
    if (failed) {
      legacy.holds = failed.holds;
      legacy.holders = failed.holders;
      legacy.conflicts = failed.conflicts;
    }
    decision.attempts.push(legacy);
    if (candidate.code !== "available" || candidate.end === undefined) continue;
    commitTheme(desk, candidate);
    occupied.add(candidate.room, { id: request.id, kind: "allocated", begin: candidate.begin,
      end: candidate.end });
    decision.outcome = "allocated";
    decision.selected = option.id;
    decision.segments = candidate.segments.map(row => ({ ...row }));
    break;
  }
  return decision;
}
