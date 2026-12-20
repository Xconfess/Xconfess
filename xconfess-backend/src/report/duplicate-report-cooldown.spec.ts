import { duplicateReportCooldownStart, DUPLICATE_REPORT_COOLDOWN_MS } from './reports.service';

describe('duplicate-report cooldown policy', () => {
  const now = Date.UTC(2026, 11, 17, 12, 0, 0);

  it('uses a 24-hour window', () => {
    expect(DUPLICATE_REPORT_COOLDOWN_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('starts exactly one cooldown window before the submission time', () => {
    expect(duplicateReportCooldownStart(now).toISOString()).toBe(
      '2026-12-16T12:00:00.000Z',
    );
  });

  it('expires reports submitted after the window', () => {
    const start = duplicateReportCooldownStart(now);
    const priorReportAt = new Date(now - DUPLICATE_REPORT_COOLDOWN_MS - 1);
    expect(priorReportAt > start).toBe(false);

    const recentReportAt = new Date(now - DUPLICATE_REPORT_COOLDOWN_MS + 1);
    expect(recentReportAt > start).toBe(true);
  });
});
