import { Inject, Injectable, Logger } from '@nestjs/common';
import { Diagnostic, MetricSource, Reconciler } from './reconciliation';

export const METRIC_SOURCES = Symbol('METRIC_SOURCES');

const HOUR = 60 * 60 * 1000;
/** Leaves time for in-flight events to land before a window is compared. */
const SETTLE_MS = 15 * 60 * 1000;

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);
  private readonly reconciler: Reconciler;

  constructor(@Inject(METRIC_SOURCES) sources: MetricSource[]) {
    this.reconciler = new Reconciler(sources);
  }

  /** Compares the last 24 settled hours. Call from your scheduler. */
  async reconcileRecent(now = new Date()): Promise<Diagnostic[]> {
    const to = new Date(now.getTime() - SETTLE_MS);
    const from = new Date(to.getTime() - 24 * HOUR);
    const results = await this.reconciler.run({ from, to });

    for (const d of results) {
      const line = JSON.stringify({ event: 'analytics_reconciliation', ...d });
      if (d.status === 'discrepancy' || d.status === 'unavailable') this.logger.warn(line);
      else if (d.recovered) this.logger.log(line);
    }
    return results;
  }
}
