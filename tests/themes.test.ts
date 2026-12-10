import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks } from "../src/exchange/delivery.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { deskSummary, themeLicences } from "../src/screening/summary.js";
import { choice, city, delivery, initial, policy, request } from "./fixtures.js";

const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);

// Reeds/Full runs 30 minutes, Chalk/Full 25 minutes, both on the `main` track.
// A 10-minute changeover keeps the two films of the session apart.
const changeover = { minutes: 10, note: "换片、装字幕与清场" };

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: "Evening",
    theme: "Two shorts on water",
    use: "public",
    seats: 15,
    received: 74,
    priority: 4,
    earliest: 80,
    latest: 260,
    changeover,
    segments: [
      { film: "Reeds", edition: "Full", track: "main" },
      { film: "Chalk", edition: "Full", track: "main" },
    ],
    choices: [choice("Early", 100), choice("Late", 140)],
    ...overrides,
  };
}

// Chalk/Full may only be shown until minute 150 inclusive of its start; the
// grant itself expires at 160 so the 140 start is legal but the 100 one is not.
const chalkRun = (begin: number, end: number, count = 2) => ["GRANT", "ChalkRun", "1", "Chalk", "Full",
  "River", "main", "public", String(begin), String(end), "40", String(count), "Riverside screening"];
const chalk = (begin: number, end: number, count = 2) =>
  delivery("GuestArchive", "ChalkRights", 46, [chalkRun(begin, end, count)]);

test("theme segments use their own editions, tracks and licences in programme order", () => {
  const programme = readProgramme({ requests: [session()], bookings: [] }, catalogue);
  const registry = replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100);
  const result = allocate(catalogue, programme, registry, 100);
  const [decision] = result.decisions;
  assert.equal(decision.theme, true);
  assert.equal(decision.outcome, "allocated");
  assert.equal(decision.selected, "Early");
  // Reeds 100..130, plus 10 minutes changeover, then Chalk 140..165.
  assert.deepEqual(decision.segments!.map(row => [row.position, row.film, row.begin, row.end]),
    [[1, "Reeds", 100, 130], [2, "Chalk", 140, 165]]);
  assert.deepEqual(decision.segments!.map(row => row.code), ["available", "available"]);
  assert.ok(decision.segments!.every(row => row.holders!.every(item => item.selected)));
  // Each film names the grants of every one of its co-holders, per segment.
  const evidence = themeLicences(result.decisions);
  assert.deepEqual(evidence[0].licences.map(row => [row.position, row.film, row.reference]), [
    [1, "Reeds", "CityUnit/grant/CityFull"],
    [1, "Reeds", "NorthStudio/grant/RiverOne"],
    [2, "Chalk", "GuestArchive/grant/ChalkRun"],
  ]);
  assert.deepEqual(result.usage, [
    { reference: "CityUnit/grant/CityFull", count: 1 },
    { reference: "GuestArchive/grant/ChalkRun", count: 1 },
    { reference: "NorthStudio/grant/RiverOne", count: 1 },
  ]);
});

test("a theme whose second film is out of licence at show time falls through whole", () => {
  // Early: Reeds 100..130, then Chalk would start at 140 - but Chalk's grant
  // only opens at 170, so that whole candidate must be rejected. The late
  // candidate starts Chalk at 185, inside the grant, and succeeds.
  const tight = chalk(170, 260, 2);
  const programme = readProgramme({ requests: [session({ choices: [choice("Early", 100), choice("Late", 145)] })],
    bookings: [] }, catalogue);
  const registry = replay(catalogue, [source("Intake", initial, city, tight)], 100);
  const result = allocate(catalogue, programme, registry, 100);
  const [decision] = result.decisions;
  assert.equal(decision.outcome, "allocated");
  assert.equal(decision.selected, "Late");
  const early = decision.candidates!.find(row => row.choice === "Early")!;
  assert.equal(early.code, "rights_missing");
  assert.deepEqual(early.segments.map(row => [row.position, row.code]),
    [[1, "available"], [2, "rights_missing"]]);
  assert.equal(early.segments[1].holders![0].reason, "window");
  // The failed first candidate must not have spent Reeds' single use.
  const late = decision.candidates!.find(row => row.choice === "Late")!;
  assert.equal(late.code, "available");
  const river = late.segments[0].holders!.flatMap(row => row.candidates)
    .find(row => row.reference === "NorthStudio/grant/RiverOne")!;
  assert.equal(river.used, 0);
  const onlyReeds = result.usage.find(row => row.reference === "NorthStudio/grant/RiverOne");
  assert.equal(onlyReeds?.count, 1);
});

test("an all-failed theme leaves every licence count untouched for later screenings", () => {
  const programme = readProgramme({ requests: [
    session({ choices: [choice("Early", 100)] }),
    request("Solo", { priority: 1, seats: 15, choices: [choice("SoloSlot", 101, "SmallHall")] }),
  ], bookings: [] }, catalogue);
  const registry = replay(catalogue, [source("Intake", initial, city, chalk(170, 260, 2))], 100);
  const result = allocate(catalogue, programme, registry, 100);
  const [theme, solo] = result.decisions;
  assert.equal(theme.outcome, "refused");
  assert.equal(theme.selected, undefined);
  assert.equal(theme.candidates![0].code, "rights_missing");
  assert.equal(solo.outcome, "allocated");
  // Both Reeds holders' uses are still available; the failed theme took none.
  assert.deepEqual(result.usage, [
    { reference: "CityUnit/grant/CityFull", count: 1 },
    { reference: "NorthStudio/grant/RiverOne", count: 1 },
  ]);
  assert.ok(!result.usage.some(row => row.reference === "GuestArchive/grant/ChalkRun"));
});

test("a later screening may start exactly at the session's end minute, not before", () => {
  const early = readProgramme({ requests: [
    session({ choices: [choice("Early", 100)] }),
    request("Punctual", { priority: 1, film: "Chalk", choices: [choice("AtEnd", 165)] }),
    request("TooSoon", { priority: 1, film: "Chalk", choices: [choice("Before", 164, "Gallery")] }),
  ], bookings: [] }, catalogue);
  const registry = replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100);
  const result = allocate(catalogue, early, registry, 100);
  const byName = new Map(result.decisions.map(row => [row.id, row]));
  assert.equal(byName.get("Evening")!.selected, "Early");
  assert.equal(byName.get("Punctual")!.outcome, "allocated");
  assert.equal(byName.get("Punctual")!.attempts[0].begin, 165);
  assert.equal(byName.get("TooSoon")!.outcome, "refused");
  assert.equal(byName.get("TooSoon")!.attempts[0].code, "room_busy");
  // The changeover gap is still protected from other films.
  const insideGap = readProgramme({ requests: [
    session({ choices: [choice("Early", 100)] }),
    request("Gap", { priority: 1, film: "Chalk", choices: [choice("GapSlot", 135)] }),
  ], bookings: [] }, catalogue);
  const blocked = allocate(catalogue, insideGap, replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100), 100);
  assert.equal(blocked.decisions.find(row => row.id === "Gap")!.attempts[0].code, "room_busy");
});

test("an incomplete theme stays received and is never scheduled as a single film", () => {
  const partial = readProgramme({ requests: [
    session({ count: 3, segments: [
      { film: "Reeds", edition: "Full", track: "main" },
      { film: "Chalk", edition: "Full", track: "main" },
    ] }),
    request("Solo", { priority: 1, film: "Chalk", choices: [choice("Solo", 101, "SmallHall")] }),
  ], bookings: [] }, catalogue);
  const registry = replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100);
  const result = allocate(catalogue, partial, registry, 100);
  const theme = result.decisions.find(row => row.id === "Evening")!;
  assert.equal(theme.outcome, "incomplete");
  assert.deepEqual(theme.missing, [3]);
  assert.equal(theme.expected, 3);
  assert.deepEqual(theme.attempts, []);
  assert.ok(!result.usage.some(row => row.reference === "NorthStudio/grant/RiverOne"));
  assert.equal(result.decisions.find(row => row.id === "Solo")!.outcome, "allocated");
  const summary = deskSummary(result.decisions);
  assert.equal(summary.themes?.incomplete, 1);
  assert.deepEqual(summary.rooms, [{ room: "SmallHall", screenings: 1, minutes: 25 }]);
});

test("segments submitted separately are joined by theme and position", () => {
  const programme = readProgramme({ requests: [
    { ...request("Second", { film: "Chalk", edition: "Full", latest: 260, choices: [choice("Late", 140)] }),
      theme: "Evening", position: 2, count: 2 },
    { ...request("First", { latest: 260, choices: [choice("Late", 140)] }),
      theme: "Evening", position: 1, count: 2, changeover },
    request("Solo", { priority: 1, choices: [choice("Solo", 101, "SmallHall")] }),
  ], bookings: [] }, catalogue);
  const theme = programme.requests.find(row => row.id === "Evening")!;
  assert.ok("segments" in theme);
  if (!("segments" in theme)) return;
  assert.deepEqual(theme.segments.map(row => row.film), ["Reeds", "Chalk"]);
  assert.deepEqual(theme.sourceIds, ["First", "Second"]);
  assert.deepEqual(theme.changeover, changeover);
  const registry = replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100);
  const result = allocate(catalogue, programme, registry, 100);
  assert.equal(result.decisions.find(row => row.id === "Evening")!.outcome, "allocated");
  // The segment submissions are not left behind as single-film requests.
  assert.deepEqual(result.decisions.map(row => row.id).sort(), ["Evening", "Solo"]);
});

test("a hold on the second film blocks the theme, while a booking in the gap is room_busy", () => {
  const chalkHold = delivery("GuestArchive", "ChalkHold", 84,
    [["HOLD", "ChalkStop", "1", "Chalk", "Full", "River", "public", "150", "160", "Rights review"]]);
  const programme = readProgramme({ requests: [session({ choices: [choice("Early", 100)] })], bookings: [] }, catalogue);
  const held = allocate(catalogue, programme,
    replay(catalogue, [source("Intake", initial, city, chalk(100, 260), chalkHold)], 100), 100);
  assert.equal(held.decisions[0].outcome, "refused");
  assert.deepEqual(held.decisions[0].candidates![0].segments.map(row => [row.position, row.code]),
    [[1, "available"], [2, "held"]]);
  const gapped = readProgramme({ requests: [session({ choices: [choice("Early", 100)] })],
    bookings: [{ id: "Changeover", room: "Gallery", begin: 135, end: 138 }] }, catalogue);
  const blocked = allocate(catalogue, gapped,
    replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100), 100);
  assert.equal(blocked.decisions[0].outcome, "refused");
  assert.equal(blocked.decisions[0].candidates![0].segments[0].code, "room_busy");
  assert.equal(blocked.decisions[0].candidates![0].segments[0].conflicts![0].id, "Changeover");
});

test("two segments of one session may share a grant, but not overdraw it", () => {
  // Reeds and Chalk are different films, so a shared grant is only possible
  // for a single-holder film; use two editions of Chalk in one session.
  const shared = {
    id: "Double",
    theme: "Chalk twice",
    use: "public",
    seats: 15,
    received: 74,
    priority: 5,
    earliest: 80,
    latest: 260,
    changeover: { minutes: 5, note: "short reset" },
    segments: [
      { film: "Chalk", edition: "Full", track: "main" },
      { film: "Chalk", edition: "Full", track: "main" },
    ],
    choices: [choice("Early", 100)],
  };
  const run = (count: number) => {
    const programme = readProgramme({ requests: [shared], bookings: [] }, catalogue);
    return allocate(catalogue, programme,
      replay(catalogue, [source("Intake", initial, city, chalk(100, 260, count))], 100), 100);
  };
  const two = run(2);
  assert.equal(two.decisions[0].outcome, "allocated");
  assert.deepEqual(two.usage.find(row => row.reference === "GuestArchive/grant/ChalkRun"),
    { reference: "GuestArchive/grant/ChalkRun", count: 2 });
  // The second film cannot lean on the same single use twice.
  const one = run(1);
  assert.equal(one.decisions[0].outcome, "refused");
  assert.deepEqual(one.decisions[0].candidates![0].segments.map(row => [row.position, row.code]),
    [[1, "available"], [2, "rights_missing"]]);
  assert.deepEqual(one.usage, []);
});

test("a segment received after the viewing minute cannot appear in that view", () => {
  const programme = readProgramme({ requests: [
    { ...request("First", { latest: 260, choices: [choice("Early", 100)] }),
      theme: "Evening", position: 1, count: 2, changeover },
    { ...request("Second", { film: "Chalk", edition: "Full", latest: 260, received: 99,
      choices: [choice("Early", 100)] }),
      theme: "Evening", position: 2, count: 2 },
  ], bookings: [] }, catalogue);
  const registry = replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100);
  const before = allocate(catalogue, programme, registry, 98);
  assert.equal(before.decisions[0].outcome, "incomplete");
  assert.deepEqual(before.decisions[0].missing, [2]);
  const after = allocate(catalogue, programme, registry, 100);
  assert.equal(after.decisions[0].outcome, "allocated");
  assert.equal(after.decisions[0].segments!.length, 2);
});

test("a themes array can claim separate single-film requests in programme order", () => {
  const programme = readProgramme({
    requests: [
      request("ChalkPart", { film: "Chalk", edition: "Full", latest: 260, choices: [choice("Early", 100)] }),
      request("ReedsPart", { latest: 260, choices: [choice("Early", 100)] }),
    ],
    themes: [{
      id: "Evening", theme: "Two shorts on water", segments: ["ReedsPart", "ChalkPart"],
      changeover, priority: 4, earliest: 80, latest: 260, choices: [choice("Early", 100)],
    }],
    bookings: [],
  }, catalogue);
  assert.deepEqual(programme.requests.map(row => row.id), ["Evening"]);
  const theme = programme.requests[0];
  assert.ok("segments" in theme);
  if (!("segments" in theme)) return;
  assert.deepEqual(theme.segments.map(row => row.film), ["Reeds", "Chalk"]);
  assert.deepEqual(theme.sourceIds, ["ReedsPart", "ChalkPart"]);
  const result = allocate(catalogue, programme,
    replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100), 100);
  assert.equal(result.decisions[0].outcome, "allocated");
});

test("a screening after a successful theme sees the room busy and the remaining licence count", () => {
  // The theme spends Reeds' single-use RiverOne grant at 100..130.
  const programme = readProgramme({ requests: [
    session({ choices: [choice("Early", 100)] }),
    request("Next", { priority: 1, earliest: 100, latest: 220,
      choices: [choice("DirectlyAfter", 165), choice("LaterStill", 175)] }),
  ], bookings: [] }, catalogue);
  const cityWide = delivery("CityUnit", "CityWide", 45,
    [["GRANT", "CityFull", "1", "Reeds", "Full", "River", "main", "public", "100", "260", "40", "3", "Extended"]]);
  const registry = replay(catalogue, [source("Intake", initial, cityWide, chalk(100, 260))], 100);
  const result = allocate(catalogue, programme, registry, 100);
  const theme = result.decisions.find(row => row.id === "Evening")!;
  const next = result.decisions.find(row => row.id === "Next")!;
  assert.equal(theme.outcome, "allocated");
  // 165 is the exact end minute of the theme, so the room is free; RiverOne is
  // already spent, leaving the later RiverLater grant for this second film.
  assert.equal(next.outcome, "allocated");
  assert.equal(next.selected, "DirectlyAfter");
  const holders = next.attempts[0].holders!;
  // Reeds' single-use RiverOne was already spent by the theme; the next film
  // must fall back to the later grant instead of double-counting it.
  const riverOne = result.usage.find(row => row.reference === "NorthStudio/grant/RiverOne");
  assert.deepEqual(riverOne, { reference: "NorthStudio/grant/RiverOne", count: 1 });
  const selected = holders.flatMap(row => row.selected ? [row.selected.reference] : []);
  assert.ok(!selected.includes("NorthStudio/grant/RiverOne"));
  assert.ok(selected.includes("NorthStudio/grant/RiverLater"));
  assert.deepEqual(result.usage, [
    { reference: "CityUnit/grant/CityFull", count: 2 },
    { reference: "GuestArchive/grant/ChalkRun", count: 1 },
    { reference: "NorthStudio/grant/RiverLater", count: 1 },
    { reference: "NorthStudio/grant/RiverOne", count: 1 },
  ]);
});

test("a long multi-line title and changeover note survive into the report", () => {
  const title = "水与城：河岸短片双片联映\n第二部分——潮汐、闸门与夜间清场";
  const note = "第一段落幕, 换片 10 分钟\n\"引号\"与逗号都不截断";
  const programme = readProgramme({ requests: [
    session({ theme: title, changeover: { minutes: 10, note } }),
  ], bookings: [] }, catalogue);
  const theme = programme.requests[0];
  assert.ok("segments" in theme);
  if (!("segments" in theme)) return;
  assert.equal(theme.title, title);
  assert.equal(theme.changeover.note, note);
  const result = allocate(catalogue, programme,
    replay(catalogue, [source("Intake", initial, city, chalk(100, 260))], 100), 100);
  assert.equal(result.decisions[0].title, title);
  assert.deepEqual(result.decisions[0].changeover, { minutes: 10, note });
});
