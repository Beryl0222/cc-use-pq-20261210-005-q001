import { contains, findEdition, interval, use, type Edition, type Film, type Interval, type Policy, type Room, type Use } from "../rights/catalogue.js";
import { distinct, fields, id, integer, list, obj, order, words } from "../rights/check.js";

export interface Option {
  id: string;
  room: string;
  start: number;
}

export interface Request {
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

/** A theme session is complete only when every advertised segment is present. */
export const SESSION_SEGMENTS = 2;

export interface Segment {
  film: string;
  edition: string;
  track: string;
  changeover?: number;
  note?: string;
}

export interface Session {
  id: string;
  segments: Segment[];
  use: Use;
  seats: number;
  received: number;
  priority: number;
  window: Interval;
  changeover: number;
  note?: string;
  choices: Option[];
}

export interface Booking extends Interval {
  id: string;
  room: string;
}

export interface Programme {
  requests: Request[];
  sessions: Session[];
  bookings: Booking[];
}

/** The fields shared by a single screening and a theme session when ordering the desk. */
export interface Schedulable {
  id: string;
  received: number;
  priority: number;
}

function readChoice(value: unknown, name: string): Option {
  const source = obj(value, name);
  fields(source, ["id", "room", "start"], name);
  return {
    id: id(source.id, "choice id"),
    room: id(source.room, "room"),
    start: integer(source.start, "start minute", 0, 999999),
  };
}

function readChoices(value: unknown, name: string) {
  const choices = list(value, name, 1, 30, item => readChoice(item, name));
  distinct(choices.map(choice => choice.id), "choice id within " + name);
  distinct(choices.map(choice => choice.room + "/" + choice.start), "room and start within " + name);
  return choices;
}

function readRequest(value: unknown): Request {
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
    choices: readChoices(source.choices, "choices"),
  };
}

function readSegment(value: unknown): Segment {
  const source = obj(value, "session segment");
  fields(source, ["film", "edition", "track", "changeover", "note"], "session segment");
  const changeover = source.changeover === undefined ? undefined :
    integer(source.changeover, "segment changeover", 0, 180);
  return {
    film: id(source.film, "segment film"),
    edition: id(source.edition, "segment edition"),
    track: id(source.track, "segment track"),
    ...(changeover === undefined ? {} : { changeover }),
    ...(source.note === undefined ? {} : { note: words(source.note, "segment note", 560) }),
  };
}

/**
 * A session whose segment list is short is still a receipt: it is returned
 * with its present segments so the desk can hold it, never as a single film.
 */
function readSession(value: unknown): Session {
  const source = obj(value, "theme session");
  fields(source, ["id", "segments", "use", "seats", "received", "priority", "earliest",
    "latest", "changeover", "note", "choices"], "theme session");
  // Zero segments is also a receipt: the whole group may still be in transit.
  const segments = list(source.segments, "session segments", 0, SESSION_SEGMENTS, readSegment);
  return {
    id: id(source.id, "session id"),
    segments,
    use: use(source.use),
    seats: integer(source.seats, "session seats", 1, 10000),
    received: integer(source.received, "session receipt"),
    priority: integer(source.priority, "priority", 1, 5),
    window: interval(source.earliest, source.latest),
    changeover: source.changeover === undefined ? 0 :
      integer(source.changeover, "changeover minutes", 0, 180),
    ...(source.note === undefined ? {} : { note: words(source.note, "changeover note", 560) }),
    choices: readChoices(source.choices, "session choices"),
  };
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

export function readProgramme(value: unknown, policy: Policy): Programme {
  const source = obj(value, "programme");
  fields(source, ["requests", "bookings", "sessions"], "programme");
  const rooms = new Set(policy.rooms.map(room => room.id));
  const entries = list(source.requests, "requests", 0, 2500, item => obj(item, "screening request"));
  const requests: Request[] = [];
  const sessions: Session[] = [];
  // A theme session may be written in the request list with a segment list,
  // which keeps the programme team's joined-up submission in one place.
  for (const entry of entries) {
    if (Object.hasOwn(entry, "segments")) sessions.push(readSession(entry));
    else requests.push(readRequest(entry));
  }
  if (source.sessions !== undefined) {
    for (const entry of list(source.sessions, "sessions", 0, 500, item => readSession(item))) {
      sessions.push(entry);
    }
  }
  const bookings = list(source.bookings, "bookings", 0, 5000, item => readBooking(item, rooms));
  distinct([...requests.map(row => row.id), ...sessions.map(row => row.id)], "request or session");
  distinct(bookings.map(booking => booking.id), "booking");
  bookings.sort((a, b) => a.begin - b.begin || order(a.room, b.room) || order(a.id, b.id));
  return { requests, sessions, bookings };
}

export function requestOrder(a: Schedulable, b: Schedulable) {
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

function resolveMaterial(policy: Policy, filmId: string, editionId: string, track: string,
  seats: number, roomId: string, begin: number, window: Interval): SlotCheck {
  const material = findEdition(policy, filmId, editionId);
  if (!material) return { ok: false, code: "edition_unknown" };
  const room = policy.rooms.find(row => row.id === roomId);
  if (!room) return { ok: false, code: "room_unknown" };
  if (!room.tracks.includes(track) || !material.edition.tracks.includes(track)) {
    return { ok: false, code: "track_unavailable" };
  }
  if (seats > room.capacity) return { ok: false, code: "room_capacity" };
  const time = { begin, end: begin + material.edition.runtime };
  if (!contains(window, time)) return { ok: false, code: "outside_window" };
  return { ok: true, slot: { ...material, ...time, room } };
}

export function resolveSlot(policy: Policy, request: Request, option: Option): SlotCheck {
  return resolveMaterial(policy, request.film, request.edition, request.track, request.seats,
    option.room, option.start, request.window);
}

export function resolveSegment(policy: Policy, session: Session, segment: Segment,
  option: Option, begin: number): SlotCheck {
  return resolveMaterial(policy, segment.film, segment.edition, segment.track, session.seats,
    option.room, begin, session.window);
}
