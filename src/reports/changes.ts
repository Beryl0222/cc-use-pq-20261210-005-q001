import { order } from "../rights/check.js";
import type { Attempt, Decision } from "../screening/allocate.js";
import { intakeChanges } from "./intake.js";
import { fingerprint, readSeal } from "./archive.js";

function location(value: Decision | undefined) {
  const chosen = value?.attempts.find(row => row.choice === value.selected);
  return chosen ? { room: chosen.room, begin: chosen.begin, end: chosen.end } : null;
}

function attemptCodes(decision: Decision) {
  return decision.attempts.map(row => row.segments?.length
    ? { choice: row.choice, code: row.code, segments: row.segments.map(segment => segment.code) }
    : row.code);
}

function disambig(before: Decision, after: Decision) {
  if (before.outcome !== after.outcome) return "outcome";
  if ((before.kind ?? "screening") !== (after.kind ?? "screening")) return "kind";
  if (before.film !== after.film || before.edition !== after.edition || before.track !== after.track) {
    return "material";
  }
  if (fingerprint(before.segments ?? []) !== fingerprint(after.segments ?? [])) return "segments";
  if (fingerprint(location(before)) !== fingerprint(location(after))) return "slot";
  return "evidence";
}

/** The candidate and, for a theme session, the segment that blocked it. */
function failure(decision: Decision | undefined) {
  if (!decision || decision.outcome !== "refused") return null;
  const last = decision.attempts.at(-1);
  if (!last) return null;
  const blocked = last.segments?.find(row => row.code !== "available" && row.code !== "not_reached");
  return {
    choice: last.choice,
    code: last.code,
    ...(blocked ? { position: blocked.position, film: blocked.film, segment: blocked.code } : {}),
  };
}

function attempts(decision: Decision | undefined) {
  if (!decision) return null;
  return { outcome: decision.outcome, slot: location(decision), choices: attemptCodes(decision),
    failure: failure(decision) };
}

export async function compare(beforePath: string, afterPath: string) {
  const [before, after] = await Promise.all([readSeal(beforePath), readSeal(afterPath)]);
  if (before.report.festival !== after.report.festival) throw new Error("reports belong to different festivals");
  if (before.report.cutoff > after.report.cutoff) throw new Error("reports are not in receipt order");
  const earlier = new Map(before.report.screenings.map(item => [item.id, item]));
  const later = new Map(after.report.screenings.map(item => [item.id, item]));
  const ids = new Set([...earlier.keys(), ...later.keys()]);
  const screenings = [];
  for (const id of [...ids].sort(order)) {
    const a = earlier.get(id);
    const b = later.get(id);
    if (a && b && fingerprint(a) === fingerprint(b)) continue;
    screenings.push({
      id,
      change: !a ? "added" : !b ? "removed" : disambig(a, b),
      before: attempts(a),
      after: attempts(b),
    });
  }
  const oldUsed = new Map(before.report.usage.map(row => [row.reference, row.count]));
  const newUsed = new Map(after.report.usage.map(row => [row.reference, row.count]));
  const grantIds = new Set([...oldUsed.keys(), ...newUsed.keys()]);
  const licenceUsage = [];
  for (const reference of [...grantIds].sort(order)) {
    const oldCount = oldUsed.get(reference) ?? 0;
    const newCount = newUsed.get(reference) ?? 0;
    if (oldCount !== newCount) licenceUsage.push({ reference, before: oldCount, after: newCount });
  }
  return {
    from: { checksum: before.checksum, cutoff: before.report.cutoff },
    to: { checksum: after.checksum, cutoff: after.report.cutoff },
    policyChanged: before.report.inputs.policy !== after.report.inputs.policy,
    programmeChanged: before.report.inputs.programme !== after.report.inputs.programme,
    screenings,
    licenceUsage,
    intake: intakeChanges(before.report, after.report),
  };
}
