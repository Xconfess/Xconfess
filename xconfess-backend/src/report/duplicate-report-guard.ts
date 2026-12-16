export interface ReportSubmissionKey {
  reporterId: string;
  targetId: string;
  targetType: string;
}

export interface DuplicateReportResult {
  allowed: boolean;
  code: 'OK' | 'DUPLICATE_REPORT';
  retryAfterMs?: number;
}

const DEFAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Concurrency-safe duplicate-report guard keyed by (reporterId, targetType, targetId).
 * Enforces a configurable cooldown window so repeated or concurrent submissions
 * for the same target return a stable DUPLICATE_REPORT response while allowing
 * legitimate follow-up reports once the cooldown expires.
 */
export class DuplicateReportGuard {
  private readonly cooldownMs: number;
  private readonly activeSubmissions = new Map<string, number>();

  constructor(cooldownMs: number = DEFAULT_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  private buildKey(input: ReportSubmissionKey): string {
    return `${input.reporterId}:${input.targetType}:${input.targetId}`;
  }

  /**
   * Atomically checks and reserves a report submission slot.
   * Safe under concurrent calls in the same event-loop tick.
   */
  tryAcquire(input: ReportSubmissionKey, now: number = Date.now()): DuplicateReportResult {
    const key = this.buildKey(input);
    const expiresAt = this.activeSubmissions.get(key);

    if (expiresAt !== undefined && expiresAt > now) {
      return {
        allowed: false,
        code: 'DUPLICATE_REPORT',
        retryAfterMs: expiresAt - now,
      };
    }

    this.activeSubmissions.set(key, now + this.cooldownMs);
    return { allowed: true, code: 'OK' };
  }

  release(input: ReportSubmissionKey): void {
    this.activeSubmissions.delete(this.buildKey(input));
  }
}
