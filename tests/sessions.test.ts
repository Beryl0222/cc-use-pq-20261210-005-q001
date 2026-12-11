import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks } from "../src/exchange/delivery.js";
import { issue, readSeal, verify } from "../src/reports/archive.js";
import { compare } from "../src/reports/changes.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { deskSummary } from "../src/screening/summary.js";
import { chalk, chalkEarly, chalkExpired, chalkGrant, choice, city, delivery, fixture, fixtureSession, grant, initial,
  laterNorth, policy, request, secondCity, session } from "./fixtures.js";

const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);
const programme = (value: unknown) => readProgramme(value, catalogue);
const run = (...bytes: Buffer[]) => replay(catalogue, [source("Intake", ...bytes)], 100);

test("a complete theme session places both films and reserves the changeover gap", () => {
  const plan = programme(fixtureSession());
  const screening = allocate(catalogue, plan, run(initial, city, chalkEarly()), 100);
  assert.equal(screening.decisions.length, 1);
  const [double] = screening.decisions;
  assert.equal(double.kind, "session");
  assert.equal(double.outcome, "allocated");
  assert.equal(double.selected, "Early");
  const chosen = double.attempts[0];
  assert.equal(chosen.code, "available");
  // 30 min + 10 min changeover + 25 min = 65 minutes in one hall.
  assert.deepEqual([chosen.begin, chosen.end], [100, 165]);
  assert.deepEqual(chosen.segments?.map(row => [row.position, row.film, row.begin, row.end]),
    [[1, "Reeds", 100, 130], [2, "Chalk", 140, 165]]);
  assert.deepEqual(chosen.segments?.map(row => row.changeover), [0, 10]);
  // Both segments cite the licence selected for that film.
  // Reeds has two co-holders, so each must be covered by its own licence.
  assert.deepEqual(chosen.segments?.map(row => row.holders?.map(holder => holder.selected?.reference)),
    [["CityUnit/grant/CityFull", "NorthStudio/grant/RiverOne"], ["GuestArchive/grant/ChalkEarly"]]);
  const summary = deskSummary(screening.decisions);
  assert.deepEqual(summary.counts, { allocated: 1, refused: 0, received_later: 0 });
  assert.deepEqual(summary.rooms, [{ room: "Gallery", screenings: 1, minutes: 65 }]);
  assert.deepEqual(screening.usage.map(row => row.reference),
    ["CityUnit/grant/CityFull", "GuestArchive/grant/ChalkEarly", "NorthStudio/grant/RiverOne"]);
});

test("a short submission is held as a session and never scheduled as a single", () => {
  const plan = programme(fixtureSession({ session: session("Partial", {
    segments: [{ film: "Reeds", edition: "Full", track: "main" }],
    choices: [choice("Only", 100)],
  }) }));
  const screening = allocate(catalogue, plan, run(initial, city, chalkEarly()), 100);
  const [partial] = screening.decisions;
  assert.equal(partial.outcome, "incomplete");
  assert.equal(partial.kind, "session");
  assert.deepEqual(partial.attempts, []);
  assert.deepEqual(screening.usage, []);
  assert.equal(deskSummary(screening.decisions).counts.incomplete, 1);
});

test("an early slot fails when the second film's licence has expired by showtime", () => {
  // The Chalk licence runs out at minute 145, before its 140-minute start plus
  // its runtime fits, so the second segment is not covered.
  const plan = programme(fixtureSession({ session: session("Double", {
    choices: [choice("Early", 100), choice("Evening", 175)],
  }) }));
  const screening = allocate(catalogue, plan, run(initial, city, chalkExpired(), chalk(), secondCity()), 100);
  const [double] = screening.decisions;
  assert.equal(double.outcome, "allocated");
  assert.deepEqual(double.attempts.map(row => row.code), ["rights_missing", "available"]);
  const failed = double.attempts[0];
  assert.deepEqual(failed.segments?.map(row => row.code), ["available", "rights_missing"]);
  assert.equal(failed.segments?.[1].holders?.[0].reason, "window");
  // Nothing from the failed early candidate remains in the usage table.
  assert.equal(screening.usage.find(row => row.reference === "GuestArchive/grant/ChalkExpired"), undefined);
});

test("the matinee fails on the second film's expired window and leaves no trace", () => {
  // The Chalk licence starts at 170, so the Early candidate cannot license it.
  const plan = programme(fixtureSession({ session: session("Double", {
    choices: [choice("Early", 100), choice("Evening", 175)],
  }) }));
  const screening = allocate(catalogue, plan, run(initial, city, chalk(), secondCity()), 100);
  const [double] = screening.decisions;
  assert.equal(double.outcome, "allocated");
  assert.equal(double.selected, "Evening");
  assert.deepEqual(double.attempts.map(row => row.code), ["rights_missing", "available"]);
  const failed = double.attempts[0];
  assert.deepEqual(failed.segments?.map(row => row.code), ["available", "rights_missing"]);
  assert.equal(failed.segments?.[1].holders?.[0].reason, "window");
  // The failed candidate placed the first segment only tentatively; that
  // licence is untouched, and the licence covering the chosen candidate is
  // the one that records the use.
  assert.equal(screening.usage.find(row => row.reference === "NorthStudio/grant/RiverOne"), undefined);
  assert.equal(screening.usage.find(row => row.reference === "NorthStudio/grant/RiverLater")?.count, 1);
});

test("a session that fails every candidate consumes no room and no licence", () => {
  const plan = programme(fixtureSession({ session: session("Doomed", {
    choices: [choice("Early", 100), choice("Late", 170)],
  }) }));
  // No Chalk licence at all: the second segment is unlicensed everywhere.
  const screening = allocate(catalogue, plan, run(initial, city), 100);
  assert.equal(screening.decisions[0].outcome, "refused");
  assert.deepEqual(screening.decisions[0].attempts.map(row => row.code), ["rights_missing", "rights_missing"]);
  assert.deepEqual(screening.usage, []);
  assert.deepEqual(deskSummary(screening.decisions).affectedRequests,
    [{ code: "rights_missing", requests: ["Doomed"] }]);
  // A later single-film request still sees the venue free.
  const follow = programme({ requests: [request("After", { choices: [choice("Free", 100)] })],
    sessions: [session("Doomed", { choices: [choice("Early", 100)] })], bookings: [] });
  const after = allocate(catalogue, follow, run(initial, city), 100);
  assert.equal(after.decisions.find(row => row.id === "After")?.outcome, "allocated");
});

test("the next screening starts exactly at the session's ending minute", () => {
  const plan = programme({ requests: [
    request("Next", { priority: 1, choices: [choice("During", 160), choice("AtEnd", 165)] }),
  ], sessions: [session("Double")], bookings: [] });
  const screening = allocate(catalogue, plan, run(initial, city, secondCity(), chalkEarly()), 100);
  const [double, next] = screening.decisions;
  assert.equal(double.outcome, "allocated");
  assert.equal(double.attempts[0].end, 165);
  assert.equal(next.attempts[0].code, "room_busy");
  assert.equal(next.attempts[0].conflicts?.[0].id, "Double");
  assert.equal(next.selected, "AtEnd");
  assert.deepEqual([next.attempts[1].begin, next.attempts[1].code], [165, "available"]);
});

test("two segments sharing a one-use grant exhaust it, so the session is refused", () => {
  const shared = delivery("GuestArchive", "Shared", 55,
    [chalkGrant("ChalkSingle", { begin: 100, end: 260, count: 1 })]);
  const plan = programme(fixtureSession({ session: session("Same", {
    segments: [
      { film: "Chalk", edition: "Full", track: "main" },
      { film: "Chalk", edition: "Full", track: "main" },
    ],
    choices: [choice("Both", 100)],
    changeover: 5,
  }) }));
  const screening = allocate(catalogue, plan, replay(catalogue,
    [source("Intake", initial, city, shared)], 100), 100);
  const [same] = screening.decisions;
  assert.equal(same.outcome, "refused");
  assert.deepEqual(same.attempts[0].segments?.map(row => row.code), ["available", "rights_missing"]);
  assert.equal(same.attempts[0].segments?.[1].holders?.some(row => row.reason === "exhausted"), true);
  assert.deepEqual(screening.usage, []);
});

test("theme sessions are archived, verified, evidenced and compared per segment", async t => {
  const work = await fixture({
    book: fixtureSession({ session: session("Double") }),
    bytes: Buffer.concat([initial, city, chalkEarly()]),
  });
  t.after(work.close);
  const target = work.local("issued.json");
  const issued = await issue(work.inputs, 100, target);
  assert.equal(issued.report.screenings[0].kind, "session");
  assert.equal(issued.report.screenings[0].outcome, "allocated");
  const verified = await verify(target, { ...work.inputs, width: 3 });
  assert.equal(verified.verified, true);
  assert.equal(verified.requests, 1);
  // The archive digest reproduces the same commitment from the raw material.
  assert.equal((await readSeal(target)).checksum, issued.checksum);

  const citation = await evidence(target, work.inputs.manifest, "Double");
  assert.ok(citation.records.some(row => row.text.includes("ChalkEarly")));
  assert.ok(citation.records.some(row => row.text.includes("RiverOne")));
  for (const row of citation.records) assert.equal(row.text, work.bytes.subarray(row.start, row.end).toString());

  const changes = await compare(target, target);
  assert.deepEqual(changes.screenings, []);
  assert.deepEqual(changes.licenceUsage, []);
});

test("intake inspection names the failing segment and its licence for a theme session", async t => {
  const work = await fixture({
    book: fixtureSession({ session: session("Double", { choices: [choice("Early", 100)] }) }),
    bytes: Buffer.concat([initial, city, chalk()]),
  });
  t.after(work.close);
  const target = work.local("issued.json");
  await issue(work.inputs, 100, target);
  const guest = await inspectIntake(target, "GuestArchive", "GuestChalk");
  assert.equal(guest.screenings.length, 1);
  const usage = guest.screenings[0].usages[0];
  assert.equal(usage.position, 2);
  assert.equal(usage.film, "Chalk");
  assert.equal(usage.state, "rights_missing");
  assert.ok(usage.reviewed.length > 0);
});

test("an edited session segment is a material change; a short one is never a single", async t => {
  const work = await fixture({
    book: fixtureSession({ session: session("Double") }),
    bytes: Buffer.concat([initial, city, chalkEarly()]),
  });
  t.after(work.close);
  const before = work.local("before.json");
  const after = work.local("after.json");
  await issue(work.inputs, 100, before);
  await work.json("programme.json", fixtureSession({ session: session("Double", {
    segments: [
      { film: "Reeds", edition: "Full", track: "main" },
      { film: "Chalk", edition: "Full", track: "main", changeover: 25 },
    ],
  }) }));
  const revised = await issue(work.inputs, 100, after);
  assert.deepEqual([revised.report.screenings[0].attempts[0].segments?.[1].begin,
    revised.report.screenings[0].attempts[0].end], [155, 180]);
  assert.deepEqual(revised.report.screenings[0].attempts[0].segments?.map(row => row.changeover), [0, 25]);
  const changes = await compare(before, after);
  assert.deepEqual(changes.screenings.map(row => [row.id, row.change]), [["Double", "segments"]]);
  assert.equal(changes.programmeChanged, true);
  assert.equal(revised.report.screenings[0].kind, "session");
});

test("the older single-film programme keeps its report shape and remains valid", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("legacy.json");
  const issued = await issue(work.inputs, 100, target);
  assert.ok(issued.report.screenings.every(row => row.kind === undefined));
  assert.deepEqual(issued.report.summary.counts, { allocated: 2, refused: 0, received_later: 0 });
  assert.equal((await verify(target, work.inputs)).verified, true);
});

test("a later screening sees the room and the remaining count after a whole session", () => {
  // A single-use Chalk licence is spent by the session, so the following
  // single-film matinee must see the count reduced and the room free.
  const once = delivery("GuestArchive", "Once", 55, [chalkGrant("ChalkOnce", { begin: 100, end: 260, count: 1 })]);
  const plan = programme({
    requests: [request("ChalkSingle", { priority: 1, film: "Chalk", edition: "Full",
      choices: [choice("Later", 170)] })],
    sessions: [session("Double", { choices: [choice("Early", 100)] })],
    bookings: [],
  });
  const screening = allocate(catalogue, plan, replay(catalogue,
    [source("Intake", initial, city, once)], 100), 100);
  const byId = new Map(screening.decisions.map(row => [row.id, row]));
  assert.equal(byId.get("Double")?.outcome, "allocated");
  assert.deepEqual([byId.get("Double")?.attempts[0].begin, byId.get("Double")?.attempts[0].end], [100, 165]);
  const single = byId.get("ChalkSingle")!;
  assert.equal(single.outcome, "refused");
  assert.equal(single.attempts[0].holders?.[0].reason, "exhausted");
  assert.equal(screening.usage.find(row => row.reference === "GuestArchive/grant/ChalkOnce")?.count, 1);
  // The room itself is free; the refusal is a licence limit, not a collision.
  assert.deepEqual(single.attempts[0].conflicts, []);
});

test("a session may be supplied inline in the request list", () => {
  const plan = programme({ requests: [], bookings: [], sessions: [session("Inline")] });
  assert.equal(plan.sessions.length, 1);
  assert.equal(plan.sessions[0].changeover, 10);
  const inline = programme({ requests: [session("Joined")], bookings: [] });
  assert.equal(inline.sessions.length, 1);
  assert.deepEqual(inline.requests, []);
  assert.throws(() => programme({ requests: [request("Same")], sessions: [session("Same")], bookings: [] }),
    /duplicate/);
});
