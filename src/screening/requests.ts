import { contains, findEdition, interval, use, type Edition, type Film, type Interval, type Policy, type Room, type Use } from "../rights/catalogue.js";
import { distinct, fields, id, integer, list, obj, order, words } from "../rights/check.js";

export interface Option {
  id: string;
  room: string;
  start: number;
}

/**
 * A plain single-film request. The shape is unchanged from earlier editions of
 * the desk so that existing programme files keep reading and judging the same
 * way.
 */
export interface SingleRequest {
  id: string;
  film: string;
  edition: string;
  track: string;
  use: Use;
  seats: number;
  received: number;
  priority: number;
  window: Interval;
  choices: Option[];
}

export interface Changeover {
  minutes: number;
  note: string;
}

/**
 * One film inside a theme session. Segments carry their own edition, track,
 * audience limit and (optionally) a narrower viewing window. Their programme
 * order is the array order / `position`, never the catalogue order.
 */
export interface Segment {
  position: number;
  film: string;
  edition: string;
  track: string;
  use: Use;
  seats: number;
  received: number;
  window: Interval;
}

/**
 * A theme session is sold as one ticket and occupies one room for its whole
 * run, including the changeover gaps. It is therefore allocated as a single
 * unit; a failure in any segment rejects the whole candidate option.
 */
export interface ThemeRequest {
  id: string;
  theme: true;
  title: string;
  use: Use;
  seats: number;
  received: number;
  priority: number;
  window: Interval;
  changeover: Changeover;
  segments: Segment[];
  choices: Option[];
  /** Number of segments the programme team declared for this session. */
  expected: number;
  /** 1-based positions that have not been received yet. */
  missing: number[];
  /** Request ids that were folded into this session (segment submissions). */
  sourceIds: string[];
}

export type Request = SingleRequest | ThemeRequest;

export function themeRequest(request: Request): request is ThemeRequest {
  return "segments" in request;
}

export interface Booking extends Interval {
  id: string;
  room: string;
}

export interface Programme {
  requests: Request[];
  bookings: Booking[];
}

interface RawSegment {
  film: string;
  edition: string;
  track: string;
  use?: Use;
  seats?: number;
  received?: number;
  window?: Interval;
}

interface SegmentSubmission {
  theme: string;
  position: number;
  expected?: number;
  source: Record<string, unknown>;
  segment: RawSegment;
  sourceId: string;
}

const SEGMENT_FIELDS = ["film", "edition", "track", "use", "seats", "received", "earliest", "latest"] as const;
/** Fields a segmented submission may carry in addition to the film itself. */
const SUBMISSION_FIELDS = ["id", ...SEGMENT_FIELDS, "priority", "choices", "theme", "position", "order",
  "part", "count", "of", "total", "changeover", "note"] as const;
const THEME_FIELDS = ["id", "theme", "title", "segments", "use", "seats", "received", "priority",
  "earliest", "latest", "changeover", "note", "choices", "count", "segmentCount", "expected"] as const;

function readChoice(value: unknown): Option {
  const source = obj(value, "screening choice");
  fields(source, ["id", "room", "start"], "screening choice");
  return {
    id: id(source.id, "choice id"),
    room: id(source.room, "room"),
    start: integer(source.start, "start minute", 0, 999999),
  };
}

function readChoices(value: unknown): Option[] {
  const choices = list(value, "choices", 1, 30, readChoice);
  distinct(choices.map(choice => choice.id), "choice id within request");
  distinct(choices.map(choice => choice.room + "/" + choice.start), "room and start within request");
  return choices;
}

function readChangeover(value: unknown): Changeover {
  if (value === undefined) return { minutes: 0, note: "" };
  if (typeof value === "number" || typeof value === "string") {
    return { minutes: integer(value, "changeover minutes", 0, 600), note: "" };
  }
  const source = obj(value, "changeover");
  fields(source, ["minutes", "note"], "changeover");
  const note = source.note === undefined ? "" : String(source.note);
  return {
    minutes: integer(source.minutes ?? 0, "changeover minutes", 0, 600),
    note: note ? note.slice(0, 2000) : "",
  };
}

function readWindow(source: Record<string, unknown>, name: string): Interval | undefined {
  if (source.earliest === undefined && source.latest === undefined) return undefined;
  if (source.earliest === undefined || source.latest === undefined) {
    throw new Error(name + " needs both earliest and latest");
  }
  return interval(source.earliest, source.latest);
}

function readRawSegment(value: unknown): RawSegment {
  const source = obj(value, "theme segment");
  fields(source, SEGMENT_FIELDS, "theme segment");
  const window = readWindow(source, "segment window");
  return {
    film: id(source.film, "film"),
    edition: id(source.edition, "edition"),
    track: id(source.track, "track"),
    ...(source.use === undefined ? {} : { use: use(source.use) }),
    ...(source.seats === undefined ? {} : { seats: integer(source.seats, "segment seats", 1, 10000) }),
    ...(source.received === undefined ? {} : { received: integer(source.received, "segment receipt") }),
    ...(window === undefined ? {} : { window }),
  };
}

function readPriority(value: unknown) {
  return value === undefined ? 3 : integer(value, "priority", 1, 5);
}

function readSeats(value: unknown) {
  return value === undefined ? undefined : integer(value, "request seats", 1, 10000);
}

function readCount(value: unknown) {
  return value === undefined ? undefined : integer(value, "segment count", 1, 12);
}

function readTitle(value: unknown) {
  if (value === undefined) return "Theme session";
  // Titles may be long and wrap across lines, exactly like a film title.
  return words(value, "theme title");
}

function readSingle(value: unknown): SingleRequest {
  const source = obj(value, "screening request");
  fields(source, ["id", "film", "edition", "track", "use", "seats", "received", "priority",
    "earliest", "latest", "choices"], "screening request");
  return {
    id: id(source.id, "request id"),
    film: id(source.film, "film"),
    edition: id(source.edition, "edition"),
    track: id(source.track, "track"),
    use: use(source.use),
    seats: integer(source.seats, "request seats", 1, 10000),
    received: integer(source.received, "request receipt"),
    priority: integer(source.priority, "priority", 1, 5),
    window: interval(source.earliest, source.latest),
    choices: readChoices(source.choices),
  };
}

/**
 * Build a normalised theme request from already-received segments. Missing
 * declared positions are retained rather than invented, so an incomplete
 * group can be reported as received but never scheduled as a single film.
 */
function buildTheme(
  session: string,
  source: Record<string, unknown>,
  segments: { position: number; segment: RawSegment | null; sourceId?: string }[],
  declared?: number,
): ThemeRequest {
  const receivedCount = segments.filter(row => row.segment).length;
  const expected = declared ?? readCount(source.count) ?? readCount(source.segmentCount) ??
    readCount(source.expected) ?? Math.max(0, ...segments.map(row => row.position));
  if (expected < 1) throw new Error("theme session has no segments");
  const ordered = segments.slice().sort((a, b) => a.position - b.position);
  distinct(ordered.map(row => String(row.position)), "segment position");
  for (const row of ordered) {
    if (row.position < 1 || row.position > expected) throw new Error("segment position outside declared count");
  }
  const present = new Set(ordered.filter(row => row.segment).map(row => row.position));
  const missing = Array.from({ length: expected }, (_, index) => index + 1).filter(
    position => !present.has(position));
  if (!receivedCount) throw new Error("theme session has no received segment");
  const defaults = {
    use: source.use === undefined ? undefined : use(source.use),
    seats: readSeats(source.seats),
    received: source.received === undefined ? undefined : integer(source.received, "request receipt"),
    window: readWindow(source, "theme window"),
  };
  const known = ordered.flatMap(row => row.segment ? [row.segment] : []);
  const windows = known.flatMap(row => row.window ? [row.window] : []);
  const derived = windows.length
    ? { begin: Math.min(...windows.map(row => row.begin)), end: Math.max(...windows.map(row => row.end)) }
    : { begin: 0, end: 999999 };
  const window = defaults.window ?? derived;
  const received = defaults.received ?? Math.max(0, ...known.map(row => row.received ?? 0));
  const segmentsOut: Segment[] = known.map(row => {
    const purpose = row.use ?? defaults.use;
    const seats = row.seats ?? defaults.seats;
    if (!purpose) throw new Error("theme segment has no use");
    if (seats === undefined) throw new Error("theme segment has no seat count");
    return {
      position: ordered.find(item => item.segment === row)!.position,
      film: row.film,
      edition: row.edition,
      track: row.track,
      use: purpose,
      seats,
      received: row.received ?? received,
      window: row.window ?? window,
    };
  });
  const first = segmentsOut[0];
  return {
    id: session,
    theme: true,
    title: readTitle(source.title ?? source.theme),
    use: first.use,
    seats: first.seats,
    received,
    priority: readPriority(source.priority),
    window,
    changeover: readChangeover(source.changeover),
    segments: segmentsOut,
    choices: readChoices(source.choices),
    expected,
    missing,
    sourceIds: ordered.flatMap(row => row.sourceId ? [row.sourceId] : []),
  };
}

function readInlineTheme(source: Record<string, unknown>): ThemeRequest {
  const session = id(source.id, "request id");
  fields(source, ["id", ...THEME_FIELDS], "theme session");
  const rows = list(source.segments, "segments", 0, 12, value => readRawSegment(value));
  if (!rows.length) throw new Error("theme session has no received segment");
  return buildTheme(session, source, rows.map((segment, index) => ({ position: index + 1, segment })));
}

function readSubmission(source: Record<string, unknown>): SegmentSubmission {
  fields(source, SUBMISSION_FIELDS, "screening request");
  let theme: string;
  let position: unknown;
  let count: unknown;
  if (typeof source.theme === "string") {
    theme = id(source.theme, "theme id");
    position = source.position ?? source.order ?? source.part;
    count = source.count ?? source.of ?? source.total;
  } else {
    const group = obj(source.theme, "theme grouping");
    fields(group, ["id", "position", "count", "changeover", "note", "title"], "theme grouping");
    theme = id(group.id, "theme id");
    position = group.position ?? source.position ?? source.order ?? source.part;
    count = group.count ?? source.count ?? source.of ?? source.total;
  }
  const window = readWindow(source, "segment window");
  return {
    theme,
    position: integer(position, "segment position", 1, 12),
    ...(count === undefined ? {} : { expected: integer(count, "segment count", 1, 12) }),
    source,
    // Copy the film's own fields out of the submission; the grouping keys and
    // request id are not part of the segment itself.
    segment: { film: id(source.film, "film"), edition: id(source.edition, "edition"),
      track: id(source.track, "track"),
      ...(source.use === undefined ? {} : { use: use(source.use) }),
      ...(source.seats === undefined ? {} : { seats: integer(source.seats, "segment seats", 1, 10000) }),
      ...(source.received === undefined ? {} : { received: integer(source.received, "segment receipt") }),
      ...(window === undefined ? {} : { window }) },
    sourceId: id(source.id, "request id"),
  };
}

function readThemeDefinition(value: unknown, singles: Map<string, SingleRequest>) {
  const source = obj(value, "theme");
  fields(source, THEME_FIELDS, "theme");
  const session = id(source.id, "theme id");
  const entries = list(source.segments, "segments", 0, 12, row => row);
  let declared = readCount(source.count) ?? readCount(source.segmentCount) ?? readCount(source.expected);
  const rows: { position: number; segment: RawSegment | null; sourceId?: string }[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const position = index + 1;
    if (typeof entry === "string") {
      const name = id(entry, "segment request");
      const request = singles.get(name);
      if (!request) {
        rows.push({ position, segment: null, sourceId: name });
        continue;
      }
      singles.delete(name);
      rows.push({ position, sourceId: name, segment: {
        film: request.film, edition: request.edition, track: request.track, use: request.use,
        seats: request.seats, received: request.received, window: request.window,
      } });
    } else {
      rows.push({ position, segment: readRawSegment(entry) });
    }
  }
  // A declaration longer than the list keeps its unreceived tail visible.
  const highest = rows.length ? rows[rows.length - 1].position : 0;
  declared ??= highest;
  if (declared > highest) {
    for (let position = highest + 1; position <= declared; position++) rows.push({ position, segment: null });
  }
  return buildTheme(session, source, rows, declared);
}

export function readProgramme(value: unknown, policy: Policy): Programme {
  const source = obj(value, "programme");
  fields(source, ["requests", "bookings", "themes"], "programme");
  const rooms = new Set(policy.rooms.map(room => room.id));
  const raw = list(source.requests, "requests", 0, 2500, item => obj(item, "screening request"));
  const themes: ThemeRequest[] = [];
  const singles = new Map<string, SingleRequest>();
  const submissions: SegmentSubmission[] = [];
  for (const item of raw) {
    if (item.segments !== undefined) themes.push(readInlineTheme(item));
    else if (item.theme !== undefined) submissions.push(readSubmission(item));
    else {
      const request = readSingle(item);
      if (singles.has(request.id)) throw new Error("duplicate request");
      singles.set(request.id, request);
    }
  }
  const groups = new Map<string, SegmentSubmission[]>();
  for (const submission of submissions) {
    if (singles.has(submission.theme)) throw new Error("duplicate theme and request id");
    const group = groups.get(submission.theme) ?? [];
    group.push(submission);
    groups.set(submission.theme, group);
  }
  for (const [session, group] of groups) {
    group.sort((a, b) => a.position - b.position);
    const declared = group.find(row => row.expected !== undefined)?.expected ?? group.length;
    const first = group[0];
    themes.push(buildTheme(session, first.source, group.map(row => ({
      position: row.position, segment: row.segment, sourceId: row.sourceId })), declared));
  }
  if (source.themes !== undefined) {
    const definitions = list(source.themes, "themes", 0, 250, row => row);
    for (const definition of definitions) themes.push(readThemeDefinition(definition, singles));
  }
  const requests: Request[] = [...singles.values(), ...themes];
  const bookings = list(source.bookings, "bookings", 0, 5000, value => readBooking(value, rooms));
  distinct(requests.map(request => request.id), "request");
  distinct(bookings.map(booking => booking.id), "booking");
  bookings.sort((a, b) => a.begin - b.begin || order(a.room, b.room) || order(a.id, b.id));
  return { requests, bookings };
}

function readBooking(value: unknown, rooms: Set<string>): Booking {
  const source = obj(value, "confirmed booking");
  fields(source, ["id", "room", "begin", "end"], "confirmed booking");
  const room = id(source.room, "booking room");
  if (!rooms.has(room)) throw new Error("booking room is unregistered");
  return {
    id: id(source.id, "booking id"),
    room,
    ...interval(source.begin, source.end),
  };
}

export function requestOrder(a: Request, b: Request) {
  return b.priority - a.priority || a.received - b.received || order(a.id, b.id);
}

export interface Slot extends Interval {
  room: Room;
  film: Film;
  edition: Edition;
}

export type SlotCheck =
  | { ok: true; slot: Slot }
  | { ok: false; code: string };

/**
 * Resolve one film's material and venue. Theme segments use the same checks as
 * single-film requests, but at the segment's own start minute.
 */
export function resolveFilmSlot(policy: Policy, filmName: string, editionName: string, track: string,
  seats: number, roomName: string, start: number, window: Interval): SlotCheck {
  const material = findEdition(policy, filmName, editionName);
  if (!material) return { ok: false, code: "edition_unknown" };
  const room = policy.rooms.find(row => row.id === roomName);
  if (!room) return { ok: false, code: "room_unknown" };
  if (!room.tracks.includes(track) || !material.edition.tracks.includes(track)) {
    return { ok: false, code: "track_unavailable" };
  }
  if (seats > room.capacity) return { ok: false, code: "room_capacity" };
  const time = { begin: start, end: start + material.edition.runtime };
  if (!contains(window, time)) return { ok: false, code: "outside_window" };
  return { ok: true, slot: { ...material, ...time, room } };
}

export function resolveSlot(policy: Policy, request: SingleRequest, option: Option): SlotCheck {
  return resolveFilmSlot(policy, request.film, request.edition, request.track, request.seats,
    option.room, option.start, request.window);
}
