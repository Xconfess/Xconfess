/**
 * Reconciles event-derived aggregates against persisted product records.
 * Product records are authoritative for every metric listed here.
 * Event-only metrics have nothing to compare against and do not belong here.
 */
export interface Window {
  from: Date; // inclusive
  to: Date; // exclusive
}

export interface MetricPolicy {
  key: string;
  authoritative: 'product_records';
  /** Events above records, as a fraction of records (e.g. later hard deletes). */
  maxEventExcess: number;
  /** Events below records, as a fraction of records (e.g. best-effort delivery). */
  maxEventShortfall: number;
  /** First instant for which events were emitted. Earlier data is not compared. */
  eventsSince?: Date;
}

export interface MetricSource {
  policy: MetricPolicy;
  countRecords(window: Window): Promise<number>;
  countEvents(window: Window): Promise<number>;
}

export type Status = 'match' | 'expected_divergence' | 'discrepancy' | 'unavailable';

export type Reason =
  | 'counts_equal'
  | 'within_event_excess'
  | 'within_event_shortfall'
  | 'event_excess'
  | 'event_shortfall'
  | 'before_event_coverage'
  | 'record_read_failed'
  | 'event_read_failed';

/** Safe to log: fixed strings, numbers and timestamps only. */
export interface Diagnostic {
  metric: string;
  authoritative: 'product_records';
  status: Status;
  reason: Reason;
  from: string;
  to: string;
  records: number | null;
  events: number | null;
  delta: number | null; // events - records
  recovered: boolean;
}

const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

async function safeCount(read: () => Promise<number>): Promise<number | null> {
  try {
    const n = await read();
    return isCount(n) ? n : null;
  } catch {
    // Deliberately discarded: driver errors can carry SQL parameters and row data.
    return null;
  }
}

export function classify(
  records: number,
  events: number,
  policy: MetricPolicy,
): { status: Status; reason: Reason } {
  const delta = events - records;
  if (delta === 0) return { status: 'match', reason: 'counts_equal' };

  const excess = delta > 0;
  const ratio = records === 0 ? Infinity : Math.abs(delta) / records;
  const limit = excess ? policy.maxEventExcess : policy.maxEventShortfall;

  return ratio <= limit
    ? {
        status: 'expected_divergence',
        reason: excess ? 'within_event_excess' : 'within_event_shortfall',
      }
    : { status: 'discrepancy', reason: excess ? 'event_excess' : 'event_shortfall' };
}

export class Reconciler {
  private readonly open = new Set<string>();

  constructor(private readonly sources: readonly MetricSource[]) {}

  async run(window: Window): Promise<Diagnostic[]> {
    const results: Diagnostic[] = [];
    for (const source of this.sources) {
      results.push(await this.reconcile(source, window));
    }
    return results;
  }

  private async reconcile(source: MetricSource, window: Window): Promise<Diagnostic> {
    const { policy } = source;
    const since = policy.eventsSince;
    const from = since && since > window.from ? since : window.from;
    const base = {
      metric: policy.key,
      authoritative: policy.authoritative,
      from: from.toISOString(),
      to: window.to.toISOString(),
      recovered: false,
    };

    if (from >= window.to) {
      return {
        ...base,
        status: 'expected_divergence',
        reason: 'before_event_coverage',
        records: null,
        events: null,
        delta: null,
      };
    }

    const range = { from, to: window.to };
    const [records, events] = await Promise.all([
      safeCount(() => source.countRecords(range)),
      safeCount(() => source.countEvents(range)),
    ]);

    if (records === null || events === null) {
      // An outage is not a recovery, so any open discrepancy stays open.
      return {
        ...base,
        status: 'unavailable',
        reason: records === null ? 'record_read_failed' : 'event_read_failed',
        records,
        events,
        delta: null,
      };
    }

    const verdict = classify(records, events, policy);
    let recovered = false;
    if (verdict.status === 'discrepancy') this.open.add(policy.key);
    else recovered = this.open.delete(policy.key);

    return { ...base, ...verdict, records, events, delta: events - records, recovered };
  }
}
