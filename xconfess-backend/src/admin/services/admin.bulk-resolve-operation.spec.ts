/**
 * Bulk report resolution as one traceable operator action (Issue #2535):
 * a shared operation ID links the per-report audit entries, partial outcomes
 * are explicit, and a retry with the same operation ID replays the original
 * result instead of changing state or writing audit entries again.
 *
 * Mocked persistence; the PostgreSQL behaviour (advisory lock, jsonb lookup,
 * concurrent retries) is covered by admin.bulk-resolve-operation.pg.spec.ts.
 */
import { ConflictException } from '@nestjs/common';
import { AdminService } from './admin.service';
import { ReportStatus } from '../entities/report.entity';
import { AuditActionType } from '../../audit-log/audit-log.entity';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OP_ID = 'c4e1a9b2-7f3d-4a6e-8b5c-0d2f1e3a9b78';

function build(reports: Array<{ id: string; status: ReportStatus }>) {
  const find = jest.fn(async () => reports.map((r) => ({ ...r })));
  const save = jest.fn(async (rows) => rows);
  /** Rows returned by the audit lookup when an operationId is supplied. */
  let recorded: unknown[] = [];
  const query = jest.fn(async (sql: string, _params?: unknown[]) =>
    sql.includes('pg_advisory_xact_lock') ? [{}] : recorded,
  );
  const manager = { getRepository: jest.fn(() => ({ find, save })), query };
  const reportRepository: any = {
    manager: {
      transaction: jest.fn(async (work: (m: unknown) => Promise<unknown>) =>
        work(manager),
      ),
    },
  };
  const moderationService: any = { logAction: jest.fn() };
  const eventEmitter = { emit: jest.fn() };
  const service = new AdminService(
    reportRepository,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    moderationService,
    { findById: jest.fn() } as any,
    { get: jest.fn() } as any,
    eventEmitter as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const auditCalls = () =>
    moderationService.logAction.mock.calls.map(
      ([adminId, action, entityType, entityId, metadata, notes]: any[]) => ({
        adminId,
        action,
        entityType,
        entityId,
        metadata,
        notes,
      }),
    );
  return {
    service,
    find,
    save,
    query,
    eventEmitter,
    moderationService,
    auditCalls,
    setRecorded: (rows: unknown[]) => {
      recorded = rows;
    },
  };
}

/** Audit rows as the replay lookup reads them back from audit_logs. */
const recordedRows = (
  calls: ReturnType<ReturnType<typeof build>['auditCalls']>,
) =>
  calls.map((c) => ({
    entity_id: c.entityId,
    admin_id: c.adminId,
    notes: c.notes,
    metadata: c.metadata,
  }));

describe('AdminService.bulkResolveReports — operation correlation (#2535)', () => {
  it('links every per-report audit entry with one generated operation ID', async () => {
    const t = build([
      { id: 'r1', status: ReportStatus.PENDING },
      { id: 'r2', status: ReportStatus.DISMISSED },
    ]);

    const result = await t.service.bulkResolveReports(
      ['r1', 'r2', 'r3'],
      7,
      'batch',
    );

    expect(result.operationId).toMatch(UUID);
    expect(result.replayed).toBe(false);
    const entries = t.auditCalls();
    expect(entries).toHaveLength(3);
    entries.forEach((entry, index) => {
      expect(entry).toMatchObject({
        adminId: 7,
        action: AuditActionType.BULK_ACTION,
        entityType: 'report',
        notes: 'batch',
        metadata: {
          action: 'bulk_resolve',
          operationId: result.operationId,
          index,
          operationSize: 3,
        },
      });
    });
    // No lookup needed: a freshly generated ID cannot have been used before.
    expect(t.query).not.toHaveBeenCalled();
  });

  it('uses a fresh operation ID for each call that does not supply one', async () => {
    const t = build([{ id: 'r1', status: ReportStatus.PENDING }]);
    const a = await t.service.bulkResolveReports(['r1'], 7, null);
    const b = await t.service.bulkResolveReports(['r1'], 7, null);
    expect(a.operationId).not.toBe(b.operationId);
  });

  it('represents partial outcomes per report', async () => {
    const t = build([
      { id: 'ok', status: ReportStatus.PENDING },
      { id: 'done', status: ReportStatus.RESOLVED },
      { id: 'dismissed', status: ReportStatus.DISMISSED },
    ]);

    const result = await t.service.bulkResolveReports(
      ['ok', 'done', 'dismissed', 'missing'],
      7,
      null,
    );

    expect(result).toMatchObject({
      requested: 4,
      resolved: 1,
      skipped: 2,
      notFound: 1,
      outcomes: [
        { id: 'ok', outcome: 'resolved', previousStatus: ReportStatus.PENDING },
        {
          id: 'done',
          outcome: 'skipped',
          previousStatus: ReportStatus.RESOLVED,
        },
        {
          id: 'dismissed',
          outcome: 'skipped',
          previousStatus: ReportStatus.DISMISSED,
        },
        { id: 'missing', outcome: 'not_found' },
      ],
    });
    expect(t.auditCalls().map((c) => c.metadata.outcome)).toEqual([
      'resolved',
      'skipped',
      'skipped',
      'not_found',
    ]);
    // Only the pending report changes state.
    expect(t.save).toHaveBeenCalledTimes(1);
    expect(t.save.mock.calls[0][0].map((r: any) => r.id)).toEqual(['ok']);
  });

  it('treats a report listed twice as one report', async () => {
    const t = build([{ id: 'r1', status: ReportStatus.PENDING }]);

    const result = await t.service.bulkResolveReports(['r1', 'r1'], 7, null);

    expect(result).toMatchObject({ requested: 1, resolved: 1, skipped: 0 });
    expect(t.auditCalls()).toHaveLength(1);
  });

  describe('retries with a supplied operation ID', () => {
    it('replays the original result without acting again', async () => {
      const t = build([
        { id: 'r1', status: ReportStatus.PENDING },
        { id: 'r2', status: ReportStatus.DISMISSED },
      ]);
      const first = await t.service.bulkResolveReports(
        ['r1', 'r2', 'r3'],
        7,
        'batch',
        undefined,
        OP_ID,
      );
      expect(first).toMatchObject({ operationId: OP_ID, replayed: false });

      t.setRecorded(recordedRows(t.auditCalls()));
      jest.clearAllMocks();

      const retry = await t.service.bulkResolveReports(
        ['r1', 'r2', 'r3'],
        7,
        'batch',
        undefined,
        OP_ID,
      );

      expect(retry).toEqual({ ...first, replayed: true });
      expect(t.find).not.toHaveBeenCalled();
      expect(t.save).not.toHaveBeenCalled();
      expect(t.moderationService.logAction).not.toHaveBeenCalled();
      expect(t.eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('locks the operation ID before looking it up', async () => {
      const t = build([{ id: 'r1', status: ReportStatus.PENDING }]);
      await t.service.bulkResolveReports(['r1'], 7, null, undefined, OP_ID);

      const [lockSql, lockArgs] = t.query.mock.calls[0];
      expect(lockSql).toContain('pg_advisory_xact_lock');
      expect(lockArgs).toEqual([`bulk_resolve:${OP_ID}`]);
      expect(t.query.mock.calls[1][0]).toContain('audit_logs');
    });

    it.each([
      ['a different admin', { adminId: 8 }],
      ['a different report list', { ids: ['r1', 'r9'] }],
      ['reordered reports', { ids: ['r2', 'r1'] }],
      ['different notes', { notes: 'other' }],
    ])('rejects reuse for %s with 409', async (_label, change: any) => {
      const t = build([
        { id: 'r1', status: ReportStatus.PENDING },
        { id: 'r2', status: ReportStatus.PENDING },
      ]);
      await t.service.bulkResolveReports(
        ['r1', 'r2'],
        7,
        'batch',
        undefined,
        OP_ID,
      );
      t.setRecorded(recordedRows(t.auditCalls()));
      jest.clearAllMocks();

      await expect(
        t.service.bulkResolveReports(
          change.ids ?? ['r1', 'r2'],
          change.adminId ?? 7,
          change.notes ?? 'batch',
          undefined,
          OP_ID,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(t.save).not.toHaveBeenCalled();
      expect(t.moderationService.logAction).not.toHaveBeenCalled();
    });

    it('treats a retry listing a report twice as the same request', async () => {
      const t = build([{ id: 'r1', status: ReportStatus.PENDING }]);
      await t.service.bulkResolveReports(['r1'], 7, null, undefined, OP_ID);
      t.setRecorded(recordedRows(t.auditCalls()));

      await expect(
        t.service.bulkResolveReports(['r1', 'r1'], 7, null, undefined, OP_ID),
      ).resolves.toMatchObject({ replayed: true, resolved: 1 });
    });
  });

  it('emits the realtime update only for reports it changed', async () => {
    const t = build([
      { id: 'r1', status: ReportStatus.PENDING },
      { id: 'r2', status: ReportStatus.RESOLVED },
    ]);
    await t.service.bulkResolveReports(['r1', 'r2'], 7, null);

    expect(t.eventEmitter.emit).toHaveBeenCalledTimes(1);
    const [, published] = t.eventEmitter.emit.mock.calls[0];
    expect(published.map((r: any) => r.id)).toEqual(['r1']);
  });
});
