/**
 * Bulk report resolution against a real PostgreSQL schema (Issue #2535):
 * concurrent retries sharing an operation ID, the advisory lock, and the
 * jsonb lookup of recorded audit entries.
 *
 * Runs when PG_INTEGRATION=true, or in CI when DB_HOST is set.
 */
import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AdminService } from './admin.service';
import { ModerationService } from './moderation.service';
import { Report, ReportStatus, ReportType } from '../entities/report.entity';
import { AuditLog, AuditActionType } from '../../audit-log/audit-log.entity';
import { AuditLogRedactionService } from '../../audit-log/audit-log-redaction.service';
import { AnonymousConfession } from '../../confession/entities/confession.entity';
import { AnonymousUser } from '../../user/entities/anonymous-user.entity';
import { User } from '../../user/entities/user.entity';
import {
  describePostgres,
  createReliabilityDatabase,
  destroyReliabilityDatabase,
  createTestUser,
} from '../../../test/utils/reliability-postgres';

const PARALLEL = 8;

describePostgres(
  'bulk report resolution operations on PostgreSQL (#2535)',
  () => {
    let ds: DataSource;
    let service: AdminService;
    let admin: User;
    let otherAdmin: User;
    let confession: AnonymousConfession;
    let emit: jest.Mock;

    const reports = () => ds.getRepository(Report);
    const auditFor = (operationId: string) =>
      ds.query(
        `SELECT "entity_id", "metadata" FROM "audit_logs"
        WHERE "action" = $1 AND "metadata"->>'operationId' = $2
        ORDER BY ("metadata"->>'index')::int`,
        [AuditActionType.BULK_ACTION, operationId],
      );

    const createReports = async (...statuses: ReportStatus[]) =>
      Promise.all(
        statuses.map((status) =>
          reports().save(
            reports().create({
              confessionId: confession.id,
              type: ReportType.SPAM,
              reason: 'synthetic',
              status,
            }),
          ),
        ),
      ).then((rows) => rows.map((r) => r.id));

    beforeAll(async () => {
      ds = await createReliabilityDatabase();
      admin = await createTestUser(ds);
      otherAdmin = await createTestUser(ds);
      const anonymousUser = await ds.getRepository(AnonymousUser).save({});
      confession = await ds
        .getRepository(AnonymousConfession)
        .save({ message: 'synthetic confession', anonymousUser });

      emit = jest.fn();
      service = new AdminService(
        ds.getRepository(Report),
        ds.getRepository(AnonymousConfession),
        ds.getRepository(User),
        {} as any,
        {} as any,
        new ModerationService(
          ds.getRepository(AuditLog),
          new AuditLogRedactionService(),
        ),
        { findById: jest.fn() } as any,
        { get: jest.fn() } as any,
        { emit } as any,
        {} as any,
        {} as any,
        {} as any,
      );
    }, 30000);

    beforeEach(() => emit.mockClear());

    afterAll(() => destroyReliabilityDatabase(ds));

    it('runs parallel retries of one operation once and replays it to the rest', async () => {
      const [p1, p2, dismissed] = await createReports(
        ReportStatus.PENDING,
        ReportStatus.PENDING,
        ReportStatus.DISMISSED,
      );
      const missing = randomUUID();
      const ids = [p1, p2, dismissed, missing];
      const operationId = randomUUID();

      const results = await Promise.all(
        Array.from({ length: PARALLEL }, () =>
          service.bulkResolveReports(
            ids,
            admin.id,
            'batch',
            undefined,
            operationId,
          ),
        ),
      );

      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      const original = results.find((r) => !r.replayed)!;
      for (const r of results) {
        expect(r).toEqual({ ...original, replayed: r.replayed });
      }
      expect(original).toMatchObject({
        operationId,
        requested: 4,
        resolved: 2,
        skipped: 1,
        notFound: 1,
      });

      // One audit entry per report, all linked, none duplicated by retries.
      const audit = await auditFor(operationId);
      expect(audit.map((a: any) => a.entity_id)).toEqual(ids);
      expect(audit.map((a: any) => a.metadata.outcome)).toEqual([
        'resolved',
        'resolved',
        'skipped',
        'not_found',
      ]);
      expect(audit.every((a: any) => a.metadata.operationSize === 4)).toBe(
        true,
      );

      const stored = await reports().findByIds([p1, p2, dismissed]);
      const byId = new Map(stored.map((r) => [r.id, r]));
      expect(byId.get(p1)!.status).toBe(ReportStatus.RESOLVED);
      // Default version is 1: exactly one increment means one state change.
      expect(byId.get(p1)!.version).toBe(2);
      expect(byId.get(p2)!.version).toBe(2);
      expect(byId.get(p2)!.status).toBe(ReportStatus.RESOLVED);
      expect(byId.get(dismissed)!.status).toBe(ReportStatus.DISMISSED);
      expect(emit).toHaveBeenCalledTimes(1);
    });

    it('replays a committed operation on a later retry', async () => {
      const [p1] = await createReports(ReportStatus.PENDING);
      const operationId = randomUUID();
      const first = await service.bulkResolveReports(
        [p1],
        admin.id,
        null,
        undefined,
        operationId,
      );
      emit.mockClear();

      const retry = await service.bulkResolveReports(
        [p1],
        admin.id,
        null,
        undefined,
        operationId,
      );

      expect(retry).toEqual({ ...first, replayed: true });
      expect(await auditFor(operationId)).toHaveLength(1);
      expect(emit).not.toHaveBeenCalled();
    });

    it('rejects reuse of an operation ID by another admin or for other reports', async () => {
      const [p1, p2] = await createReports(
        ReportStatus.PENDING,
        ReportStatus.PENDING,
      );
      const operationId = randomUUID();
      await service.bulkResolveReports(
        [p1],
        admin.id,
        null,
        undefined,
        operationId,
      );

      await expect(
        service.bulkResolveReports(
          [p1],
          otherAdmin.id,
          null,
          undefined,
          operationId,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        service.bulkResolveReports(
          [p2],
          admin.id,
          null,
          undefined,
          operationId,
        ),
      ).rejects.toBeInstanceOf(ConflictException);

      expect((await reports().findOneBy({ id: p2 }))!.status).toBe(
        ReportStatus.PENDING,
      );
      expect(await auditFor(operationId)).toHaveLength(1);
    });

    it('never resolves a report twice across parallel operations without an ID', async () => {
      const ids = await createReports(
        ReportStatus.PENDING,
        ReportStatus.PENDING,
        ReportStatus.PENDING,
      );

      const results = await Promise.all(
        Array.from({ length: PARALLEL }, () =>
          service.bulkResolveReports(ids, admin.id, null),
        ),
      );

      // Each call is its own operation...
      expect(new Set(results.map((r) => r.operationId)).size).toBe(PARALLEL);
      // ...but each report is resolved by exactly one of them.
      for (const id of ids) {
        const resolvedBy = results.filter((r) =>
          r.outcomes.some((o) => o.id === id && o.outcome === 'resolved'),
        );
        expect(resolvedBy).toHaveLength(1);
      }
      const stored = await reports().findByIds(ids);
      expect(stored.map((r) => r.version)).toEqual([2, 2, 2]);
    });
  },
);
