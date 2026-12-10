import type { Origin } from "../exchange/delivery.js";
import { contains, intersects } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference, type Grant, type Hold } from "../rights/filings.js";
import type { Registry } from "../rights/register.js";
import type { Slot } from "./requests.js";

export interface GrantEvidence {
  holder: string;
  reference: string;
  version: number;
  allowance: number;
  used: number;
  origin: Origin;
}

export interface HoldEvidence {
  reference: string;
  version: number;
  origin: Origin;
}

export interface HolderResult {
  holder: string;
  reason: "covered" | "missing" | "window" | "seats" | "exhausted";
  candidates: GrantEvidence[];
  selected?: GrantEvidence;
}

/** What one segment asks of the licence desk. */
export interface LicenceQuery {
  film: string;
  edition: string;
  track: string;
  use: string;
  seats: number;
}

function key(film: string, edition: string, district: string, purpose: string) {
  return [film, edition, district, purpose].join("/");
}

function group<T extends Grant | Hold>(rows: readonly T[]) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const location = key(row.film, row.edition, row.district, row.use);
    const current = result.get(location) ?? [];
    current.push(row);
    result.set(location, current);
  }
  return result;
}

function grantOrder(a: Grant, b: Grant) {
  return a.end - b.end || b.begin - a.begin || a.seats - b.seats ||
    order(reference(a), reference(b));
}

export class LicenceDesk {
  private readonly grants: Map<string, Grant[]>;
  private readonly holds: Map<string, Hold[]>;
  private readonly usages = new Map<string, number>();

  constructor(registry: Registry) {
    this.grants = group(registry.grants);
    this.holds = group(registry.holds);
  }

  private evidence(row: Grant, extra?: ReadonlyMap<string, number>): GrantEvidence {
    const ref = reference(row);
    // A grant opens one stage of a theme: it may have been spent by an
    // earlier film of that same session before this one is inspected.
    return {
      holder: row.origin.partner,
      reference: ref,
      version: row.version,
      allowance: row.allowance,
      used: this.used(ref, extra),
      origin: row.origin,
    };
  }

  private used(reference: string, extra?: ReadonlyMap<string, number>) {
    return (this.usages.get(reference) ?? 0) + (extra?.get(reference) ?? 0);
  }

  private holder(rows: Grant[], holder: string, slot: Slot, query: LicenceQuery,
    extra?: ReadonlyMap<string, number>): HolderResult {
    const scoped = rows.filter(row => row.origin.partner === holder && row.track === query.track);
    const covering = scoped.filter(row => contains(row, slot));
    const seating = covering.filter(row => row.seats >= query.seats).sort(grantOrder);
    const viable = seating.map(row => this.evidence(row, extra));
    const selected = viable.find(row => row.used < row.allowance);
    const reason = selected ? "covered" : !scoped.length ? "missing" : !covering.length ? "window" :
      !seating.length ? "seats" : "exhausted";
    return { holder, reason, candidates: (viable.length ? viable : covering.length ?
      covering.map(row => this.evidence(row, extra)) : scoped.map(row => this.evidence(row, extra))),
      ...(selected ? { selected } : {}) };
  }

  /**
   * `extra` lets a caller evaluate several films of one session as if the
   * grants already chosen by earlier films had been spent, without mutating
   * the live counters. Nothing is committed until the whole session passes.
   */
  inspect(film: string, edition: string, track: string, use: string, seats: number, district: string,
    slot: Slot, extra?: ReadonlyMap<string, number>) {
    const location = key(film, edition, district, use);
    const query: LicenceQuery = { film, edition, track, use, seats };
    const available = this.grants.get(location) ?? [];
    const holds = (this.holds.get(location) ?? []).filter(row => intersects(row, slot))
      .map(row => ({ reference: reference(row), version: row.version, origin: row.origin }))
      .sort((a, b) => order(a.reference, b.reference));
    const holders = slot.film.holders.map(holder => this.holder(available, holder, slot, query, extra));
    return { holds, holders };
  }

  /** Public read used when settling a whole session. */
  count(reference: string) {
    return this.usages.get(reference) ?? 0;
  }

  /** Set a counter after the caller has validated the whole session. */
  setUsed(reference: string, count: number) {
    this.usages.set(reference, count);
  }

  /** Increment counters for one already validated set of selections. Every
   * row must agree with the counter read when it was inspected, so a stale
   * evaluation can never double-spend.
   */
  commitRows(selected: (GrantEvidence | undefined)[]) {
    if (selected.some(row => !row || this.count(row.reference) !== row.used ||
      row.used >= row.allowance)) {
      throw new Error("licence accounting changed before commitment");
    }
    for (const row of selected) this.usages.set(row!.reference, row!.used + 1);
  }

  commit(holders: HolderResult[]) {
    this.commitRows(holders.map(row => row.selected));
  }

  usage() {
    return [...this.usages].sort(([a], [b]) => order(a, b))
      .map(([reference, count]) => ({ reference, count }));
  }
}
