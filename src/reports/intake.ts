import { order } from "../rights/check.js";
import { fingerprint, readSeal, type Report } from "./archive.js";

function receiptIdentities(report: Report) {
  const groups = new Map<string, Report["deliveries"]>();
  for (const row of report.deliveries) {
    if (!row.partner || !row.delivery) continue;
    const key = row.partner + "/" + row.delivery;
    const receipts = groups.get(key) ?? [];
    receipts.push(row);
    groups.set(key, receipts);
  }
  return groups;
}

export function intakeChanges(before: Report, after: Report) {
  const oldReceipts = receiptIdentities(before);
  const currentReceipts = receiptIdentities(after);
  const keys = [...new Set([...oldReceipts.keys(), ...currentReceipts.keys()])].sort(order);
  return keys.flatMap(key => {
    const previous = oldReceipts.get(key) ?? [];
    const latest = currentReceipts.get(key) ?? [];
    if (fingerprint(previous) === fingerprint(latest)) return [];
    const summary = (rows: Report["deliveries"]) => rows.map(row => ({
      state: row.status, file: row.file, sha: row.sha, begin: row.start, end: row.end,
    }));
    return [{ receipt: key, previous: summary(previous), latest: summary(latest) }];
  });
}

function findReceipt(report: Report, partner: string, delivery: string) {
  const receipts = report.deliveries.filter(row => row.partner === partner && row.delivery === delivery);
  const findings = report.handovers.flatMap(file => file.findings
    .filter(row => row.partner === partner && row.delivery === delivery)
    .map(row => ({ file: file.file, attached: file.attached, ...row })));
  return { receipts, findings };
}

function listFilings(report: Report, partner: string, delivery: string) {
  return report.filings.filter(row => row.origin.partner === partner && row.origin.delivery === delivery)
    .sort((a, b) => a.received - b.received || order(a.origin.file, b.origin.file) || a.origin.start - b.origin.start);
}

function affectedScreenings(report: Report, partner: string, delivery: string) {
  const results = [];
  for (const screening of report.screenings) {
    const usages = [];
    const themes = [];
    for (const attempt of screening.attempts) {
      const matches = (origin: { partner: string; delivery: string }) =>
        origin.partner === partner && origin.delivery === delivery;
      const holds = (attempt.holds ?? []).filter(row => matches(row.origin)).map(row => row.reference);
      const reviewed = (attempt.holders ?? []).flatMap(row => row.candidates.filter(item => matches(item.origin))
        .map(item => item.reference));
      const selected = screening.selected !== attempt.choice ? [] : (attempt.holders ?? [])
        .flatMap(row => row.selected && matches(row.selected.origin) ? [row.selected.reference] : []);
      if (holds.length || reviewed.length || selected.length) {
        usages.push({ choice: attempt.choice, state: attempt.code, holds, reviewed, selected });
      }
    }
    // For a theme session, name the exact candidate and segment that this
    // receipt touched, so a failure can be traced to one film of the bill.
    for (const candidate of screening.candidates ?? []) {
      for (const segment of candidate.segments) {
        const matches = (origin: { partner: string; delivery: string }) =>
          origin.partner === partner && origin.delivery === delivery;
        const holds = (segment.holds ?? []).filter(row => matches(row.origin)).map(row => row.reference);
        const reviewed = (segment.holders ?? []).flatMap(row => row.candidates.filter(item => matches(item.origin))
          .map(item => item.reference));
        const selected = screening.selected !== candidate.choice ? [] : (segment.holders ?? [])
          .flatMap(row => row.selected && matches(row.selected.origin) ? [row.selected.reference] : []);
        if (!holds.length && !reviewed.length && !selected.length) continue;
        themes.push({ choice: candidate.choice, candidate: candidate.code, position: segment.position,
          film: segment.film, edition: segment.edition, state: segment.code, holds, reviewed, selected });
      }
    }
    if (usages.length || themes.length) {
      results.push({ request: screening.id, outcome: screening.outcome,
        ...(screening.theme ? { theme: true } : {}), usages, ...(themes.length ? { segments: themes } : {}) });
    }
  }
  return results;
}

export async function inspectIntake(path: string, partner: string, delivery: string) {
  const { checksum, report } = await readSeal(path);
  const { receipts, findings } = findReceipt(report, partner, delivery);
  if (!receipts.length && !findings.length) throw new Error("receipt absent from report");
  return {
    checksum,
    partner,
    delivery,
    cutoff: report.cutoff,
    receipts,
    findings,
    filings: listFilings(report, partner, delivery),
    screenings: affectedScreenings(report, partner, delivery),
  };
}
