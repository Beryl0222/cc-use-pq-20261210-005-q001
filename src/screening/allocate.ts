import { intersects, type Interval, type Policy } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import type { Registry } from "../rights/register.js";
import { LicenceDesk, type HolderResult, type HoldEvidence } from "./licences.js";
import { requestOrder, resolveSegment, resolveSlot, type Booking, type Option, type Programme,
  type Request, type Segment, type Session, type Schedulable } from "./requests.js";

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
  /** Present on the candidate selected for a session and on each of its segments. */
  allocated?: boolean;
  /** 1-based position of a segment inside a theme session candidate. */
  position?: number;
  film?: string;
  edition?: string;
  track?: string;
  /** Minutes reserved before this segment for the changeover. */
  changeover?: number;
  holds?: HoldEvidence[];
  holders?: HolderResult[];
  conflicts?: Occupancy[];
  /** Segment evaluations nested under a theme session candidate. */
  segments?: Attempt[];
}

export interface DeclaredSegment {
  film: string;
  edition: string;
  track: string;
  changeover: number;
}

export interface Decision {
  id: string;
  /** Absent on single-film decisions so earlier reports keep their exact shape. */
  kind?: "session";
  film?: string;
  edition?: string;
  track?: string;
  /** Declared segment material of a theme session, used to explain changes. */
  segments?: DeclaredSegment[];
  outcome: "allocated" | "refused" | "received_later" | "incomplete";
  selected?: string;
  attempts: Attempt[];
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

function inspect(policy: Policy, occupied: Occupied, desk: LicenceDesk, request: Request, option: Option): Attempt {
  const base = { choice: option.id, room: option.room, begin: option.start };
  const result = resolveSlot(policy, request, option);
  if (!result.ok) return { ...base, code: result.code };
  const slot = result.slot;
  const conflicts = occupied.conflicts(slot.room.id, slot);
  const { holds, holders } = desk.inspect(request, slot);
  const code = conflicts.length ? "room_busy" : holds.length ? "held" :
    holders.some(row => row.reason !== "covered") ? "rights_missing" : "available";
  return { ...base, end: slot.end, code, conflicts, holds, holders };
}

function isSession(item: Request | Session): item is Session {
  return (item as Session).segments !== undefined;
}

export function segmentChangeover(session: Session, index: number) {
  if (index === 0) return 0;
  return session.segments[index].changeover ?? session.changeover;
}

/**
 * Evaluate one hall/time candidate for the whole theme session without
 * touching room reservations or licence counts. A candidate is usable only
 * when every segment is placeable and licensed; the returned interval spans
 * the changeovers so the gap between films stays with this session.
 */
function inspectSession(policy: Policy, occupied: Occupied, desk: LicenceDesk,
  session: Session, option: Option): Attempt {
  const segments: Attempt[] = [];
  const snapshot = desk.checkpoint();
  let cursor = option.start;
  let last = option.start;
  let stopped = false;
  let failure: string | undefined;
  for (let index = 0; index < session.segments.length; index++) {
    const declared: Segment = session.segments[index];
    const gap = segmentChangeover(session, index);
    const base = { choice: option.id, room: option.room, begin: cursor, position: index + 1,
      film: declared.film, edition: declared.edition, track: declared.track, changeover: gap };
    if (stopped) {
      segments.push({ ...base, code: "not_reached" });
      continue;
    }
    cursor += gap;
    const start = cursor;
    const result = resolveSegment(policy, session, declared, option, start);
    if (!result.ok) {
      segments.push({ ...base, begin: start, code: result.code });
      failure ??= result.code;
      stopped = true;
      continue;
    }
    const slot = result.slot;
    const { holds, holders } = desk.inspect({ film: declared.film, edition: declared.edition,
      track: declared.track, use: session.use, seats: session.seats }, slot);
    const code = holds.length ? "held" : holders.some(row => row.reason !== "covered") ? "rights_missing" : "available";
    if (code !== "available") {
      // Earlier segments already reserved from their grants; a second segment
      // sharing a grant sees the reduced allowance. The snapshot is restored
      // below unless the whole session commits.
      failure ??= code;
      segments.push({ ...base, begin: slot.begin, end: slot.end, code, holds, holders });
      stopped = true;
      continue;
    }
    desk.commit(holders);
    segments.push({ ...base, begin: slot.begin, end: slot.end, code, holds, holders });
    cursor = slot.end;
    last = slot.end;
  }
  if (failure !== undefined) {
    desk.restore(snapshot);
    return { choice: option.id, room: option.room, begin: option.start, code: failure, segments };
  }
  const defined: Interval = { begin: option.start, end: last };
  // The full span, including changeover minutes, is checked as one reservation
  // so another programme begins only at the session's ending minute.
  const conflicts = occupied.conflicts(option.room, defined);
  if (conflicts.length) {
    desk.restore(snapshot);
    return { choice: option.id, room: option.room, begin: option.start, end: last,
      code: "room_busy", conflicts, segments };
  }
  occupied.add(option.room, { id: session.id, kind: "allocated", begin: option.start, end: last });
  const candidate: Attempt = { choice: option.id, room: option.room, begin: option.start,
    end: last, code: "available", allocated: true, segments };
  for (const row of segments) row.allocated = true;
  return candidate;
}

function allocateSession(policy: Policy, occupied: Occupied, desk: LicenceDesk,
  session: Session, cutoff: number): Decision {
  const decision: Decision = {
    id: session.id,
    kind: "session",
    segments: session.segments.map((row, index) => ({ film: row.film, edition: row.edition,
      track: row.track, changeover: segmentChangeover(session, index) })),
    outcome: "refused",
    attempts: [],
  };
  if (session.received > cutoff) {
    decision.outcome = "received_later";
    return decision;
  }
  // A short submission is still a receipt. Hold it until the programme team
  // supplies the missing segment; never schedule it as an ordinary single.
  if (session.segments.length < 2) {
    decision.outcome = "incomplete";
    return decision;
  }
  for (const option of session.choices) {
    const attempt = inspectSession(policy, occupied, desk, session, option);
    decision.attempts.push(attempt);
    if (attempt.code !== "available") continue;
    decision.outcome = "allocated";
    decision.selected = option.id;
    break;
  }
  return decision;
}

export function allocate(policy: Policy, programme: Programme, registry: Registry, cutoff: number) {
  const occupied = new Occupied(programme.bookings);
  const desk = new LicenceDesk(registry);
  const decisions: Decision[] = [];
  const queue: (Request | Session)[] = [...programme.requests, ...programme.sessions].sort(requestOrder);
  for (const item of queue) {
    if (isSession(item)) {
      decisions.push(allocateSession(policy, occupied, desk, item, cutoff));
      continue;
    }
    const request = item;
    const decision: Decision = { id: request.id, film: request.film,
      edition: request.edition, track: request.track, outcome: "refused", attempts: [] };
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
