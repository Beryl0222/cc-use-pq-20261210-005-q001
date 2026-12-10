import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { compute, issue, readSeal, verify } from "../src/reports/archive.js";
import { compare } from "../src/reports/changes.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import { choice, city, delivery, initial, policy, request } from "./fixtures.js";

const run = promisify(execFile);
const cli = (args: string[]) => run(process.execPath, ["dist/src/cli.js", ...args]);

const chalkRun = (begin: number, end: number, count = 2) => ["GRANT", "ChalkRun", "1", "Chalk", "Full",
  "River", "main", "public", String(begin), String(end), "40", String(count), "Riverside screening"];
const chalk = (begin: number, end: number, count = 2) =>
  delivery("GuestArchive", "ChalkRights", 46, [chalkRun(begin, end, count)]);

function themeRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "Evening",
    theme: "Two shorts on water",
    use: "public",
    seats: 15,
    received: 74,
    priority: 4,
    earliest: 80,
    latest: 260,
    changeover: { minutes: 10, note: "换片、装字幕与清场" },
    segments: [
      { film: "Reeds", edition: "Full", track: "main" },
      { film: "Chalk", edition: "Full", track: "main" },
    ],
    choices: [choice("Early", 100), choice("Late", 145)],
    ...overrides,
  };
}

async function themeFixture(options: {
  programme: unknown; bytes?: Buffer; handoverAt?: number;
}) {
  const directory = await mkdtemp(join(tmpdir(), "screening-desk-theme-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) =>
    writeFile(local(name), JSON.stringify(value) + "\n");
  const bytes = options.bytes ?? Buffer.concat([initial, city, chalk(100, 260)]);
  const handoverAt = options.handoverAt ?? 100;
  await Promise.all([
    json("policy.json", policy),
    json("programme.json", options.programme),
    json("manifest.json", { sources: [{ label: "Intake", file: "receipts.csv", handover: "handover.json" }] }),
    writeFile(local("receipts.csv"), bytes),
    json("handover.json", { schema: "screening-handover/1", ...handoverFor(readChunks("Intake", [bytes]), handoverAt) }),
  ]);
  return {
    directory, local, json, bytes,
    inputs: { policy: local("policy.json"), programme: local("programme.json"),
      manifest: local("manifest.json"), width: 8192 },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

test("a theme report is byte-stable, resolvable to raw grants and intake-auditable", async t => {
  const work = await themeFixture({ programme: { requests: [themeRequest()], bookings: [] } });
  t.after(work.close);
  const target = work.local("issued.json");
  const issued = await issue(work.inputs, 100, target);
  const report = issued.report;
  const [decision] = report.screenings;
  assert.equal(decision.outcome, "allocated");
  assert.equal(decision.selected, "Early");
  assert.deepEqual(decision.segments!.map(row => [row.film, row.begin, row.end]),
    [["Reeds", 100, 130], ["Chalk", 140, 165]]);
  // Every segment names the exact filing it consumed, with a byte citation.
  const themed = report.themes!.find(row => row.request === "Evening")!;
  assert.deepEqual(themed.licences.map(row => [row.position, row.film, row.reference, row.origin.delivery]),
    [[1, "Reeds", "CityUnit/grant/CityFull", "CityOriginal"],
     [1, "Reeds", "NorthStudio/grant/RiverOne", "NorthOriginal"],
     [2, "Chalk", "GuestArchive/grant/ChalkRun", "ChalkRights"]]);
  // The same inputs at a 1-byte read width must reproduce the identical seal.
  const narrow = await compute({ ...work.inputs, width: 1 }, 100);
  assert.deepEqual(narrow, report);
  assert.equal((await verify(target, { ...work.inputs, width: 3 })).checksum, issued.checksum);
  // Evidence re-reads the original bytes cited by each segment.
  const citation = await evidence(target, work.inputs.manifest, "Evening");
  assert.equal(citation.records.length, 3);
  assert.ok(citation.records.some(row => row.text.startsWith("GRANT,ChalkRun")));
  for (const row of citation.records) {
    assert.equal(row.sha, readChunks("Intake", [work.bytes.subarray(row.start, row.end)]).sha);
  }
  // Intake names the exact candidate and segment a refusal touched.
  const intake = await inspectIntake(target, "GuestArchive", "ChalkRights");
  assert.equal(intake.screenings[0].theme, true);
  assert.deepEqual(intake.screenings[0].segments!.map(row => [row.position, row.choice, row.state]),
    [[2, "Early", "available"]]);
  assert.deepEqual(intake.screenings[0].usages, []);
});

test("a failed early candidate in the archive points at the segment and candidate that blocked it", async t => {
  const work = await themeFixture({
    programme: { requests: [themeRequest({ choices: [choice("Early", 100), choice("Late", 145)] })], bookings: [] },
    bytes: Buffer.concat([initial, city, chalk(170, 260, 2)]),
  });
  t.after(work.close);
  const target = work.local("issued.json");
  const issued = await issue(work.inputs, 100, target);
  const [decision] = issued.report.screenings;
  assert.equal(decision.selected, "Late");
  const early = decision.candidates!.find(row => row.choice === "Early")!;
  assert.equal(early.code, "rights_missing");
  assert.deepEqual(early.segments.map(row => [row.position, row.code]),
    [[1, "available"], [2, "rights_missing"]]);
  // A later issue after the Chalk rights are extended moves the whole session.
  await work.json("programme.json", { requests: [themeRequest()], bookings: [] });
  const extended = Buffer.concat([initial, city, chalk(100, 260),
    delivery("GuestArchive", "ChalkWider", 98, [chalkRun(170, 260)])]);
  await writeFile(work.local("receipts.csv"), extended);
  await work.json("handover.json", { schema: "screening-handover/1",
    ...handoverFor(readChunks("Intake", [extended]), 100) });
  const next = await issue(work.inputs, 100, work.local("next.json"));
  const changes = await compare(target, work.local("next.json"));
  assert.equal(changes.screenings[0].change, "segments");
  assert.ok(changes.screenings[0].after!.candidates!.some(row => row.choice === "Early"));
  assert.equal(changes.screenings[0].after!.candidates![0].code, "available");
  assert.ok(next.report.themes);
});

test("an incomplete theme is kept as received, with no room or licence committed", async t => {
  const programme = { requests: [
    themeRequest({ count: 3, segments: [
      { film: "Reeds", edition: "Full", track: "main" },
      { film: "Chalk", edition: "Full", track: "main" },
    ] }),
    request("Solo", { priority: 1, film: "Chalk", choices: [choice("Solo", 101, "SmallHall")] }),
  ], bookings: [] };
  const work = await themeFixture({ programme });
  t.after(work.close);
  const target = work.local("issued.json");
  const issued = await issue(work.inputs, 100, target);
  const theme = issued.report.screenings.find(row => row.id === "Evening")!;
  assert.equal(theme.outcome, "incomplete");
  assert.deepEqual(theme.missing, [3]);
  assert.equal(issued.report.themes, undefined);
  assert.deepEqual(issued.report.summary.rooms, [{ room: "SmallHall", screenings: 1, minutes: 25 }]);
  assert.deepEqual(issued.report.usage, [{ reference: "GuestArchive/grant/ChalkRun", count: 1 }]);
  assert.equal((await verify(target, work.inputs)).verified, true);
  const output = JSON.parse((await cli(["issue", "--policy", work.inputs.policy, "--programme", work.inputs.programme,
    "--manifest", work.inputs.manifest, "--cutoff", "100", "--output", work.local("again.json")])).stdout);
  assert.equal(output.pendingThemes, 1);
  assert.equal((await readSeal(work.local("again.json"))).report.screenings.length, 2);
});

test("a single-film programme keeps the earlier report shape for old archives", async t => {
  const work = await themeFixture({ programme: { requests: [
    request("First"), request("Second", { priority: 2, choices: [choice("Late", 150)] }),
  ], bookings: [] } });
  t.after(work.close);
  const issued = await issue(work.inputs, 100, work.local("plain.json"));
  // Neither the theme licence table nor the theme summary block appears.
  assert.equal(issued.report.themes, undefined);
  assert.equal("themes" in issued.report.summary, false);
  assert.deepEqual(issued.report.summary.counts, { allocated: 2, refused: 0, received_later: 0 });
  // Its sealed fingerprint is identical to a report that never knew about
  // themes, so archives issued by the previous desk still verify.
  const fields = Object.keys(issued.report).sort();
  assert.deepEqual(fields, ["cutoff", "deliveries", "festival", "filings", "handovers", "importFaults",
    "inputs", "schema", "screenings", "summary", "usage"]);
  assert.equal((await verify(work.local("plain.json"), work.inputs)).verified, true);
});
