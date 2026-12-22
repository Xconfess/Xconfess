import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuditLog } from './audit-log.entity';

/**
 * Issue #2555: retention and legal-hold controls for the admin audit log.
 *
 * Retention is OFF unless `AUDIT_LOG_RETENTION_DAYS` is set, so deploying
 * this changes nothing until an operator opts in. See
 * docs/audit-log-pagination-and-retention.md for the full policy.
 *
 * | Variable                          | Default | Bounds / meaning                         |
 * |-----------------------------------|---------|------------------------------------------|
 * | AUDIT_LOG_RETENTION_DAYS          | unset   | 0/unset = keep forever, else 30 .. 3650 |
 * | AUDIT_LOG_LEGAL_HOLD              | false   | `true` suspends every purge              |
 * | AUDIT_LOG_RETENTION_DRY_RUN       | false   | `true` only counts what would be purged  |
 * | AUDIT_LOG_RETENTION_BATCH_SIZE    | 500     | 1 .. 5000 rows per delete                |
 * | AUDIT_LOG_RETENTION_MAX_BATCHES   | 20      | 1 .. 1000 batches per run                |
 *
 * Legal hold:
 *  - Global: `AUDIT_LOG_LEGAL_HOLD=true` stops all purging.
 *  - Per entry: any row whose `metadata.legalHold` is `true` is never purged,
 *    whatever its age.
 */

export const MIN_AUDIT_LOG_RETENTION_DAYS = 30;
export const MAX_AUDIT_LOG_RETENTION_DAYS = 3650;
export const DEFAULT_AUDIT_LOG_RETENTION_BATCH_SIZE = 500;
export const MAX_AUDIT_LOG_RETENTION_BATCH_SIZE = 5000;
export const DEFAULT_AUDIT_LOG_RETENTION_MAX_BATCHES = 20;
export const MAX_AUDIT_LOG_RETENTION_MAX_BATCHES = 1000;

/** SQL predicate that excludes rows under an individual legal hold. */
export const AUDIT_LOG_NOT_ON_LEGAL_HOLD =
  "COALESCE(audit_log.metadata->>'legalHold', 'false') <> 'true'";

export interface AuditLogRetentionPolicy {
  /** null = retention disabled (keep forever). */
  retentionDays: number | null;
  legalHold: boolean;
  dryRun: boolean;
  batchSize: number;
  maxBatches: number;
}

export type AuditLogRetentionSkipReason = 'disabled' | 'legal_hold';

export interface AuditLogRetentionRunResult {
  skipped: AuditLogRetentionSkipReason | null;
  dryRun: boolean;
  cutoff: string | null;
  /** Rows deleted (0 in dry-run). */
  deleted: number;
  /** Rows eligible for deletion (dry-run only). */
  eligible: number;
  batches: number;
  /** True when the batch budget ran out before all eligible rows were purged. */
  truncated: boolean;
}

function parseBoolean(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'true';
}

function parseBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const value =
    typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function resolveAuditLogRetentionPolicy(
  get: (key: string) => unknown,
): AuditLogRetentionPolicy {
  const rawDays = get('AUDIT_LOG_RETENTION_DAYS');
  const parsedDays =
    rawDays === undefined || rawDays === null || rawDays === ''
      ? NaN
      : Number.parseInt(String(rawDays), 10);

  return {
    // 0, negative or unparseable means "keep forever"; anything else is
    // clamped so a typo can never purge recent audit history.
    retentionDays:
      Number.isFinite(parsedDays) && parsedDays > 0
        ? Math.min(
            MAX_AUDIT_LOG_RETENTION_DAYS,
            Math.max(MIN_AUDIT_LOG_RETENTION_DAYS, parsedDays),
          )
        : null,
    legalHold: parseBoolean(get('AUDIT_LOG_LEGAL_HOLD')),
    dryRun: parseBoolean(get('AUDIT_LOG_RETENTION_DRY_RUN')),
    batchSize: parseBoundedInt(
      get('AUDIT_LOG_RETENTION_BATCH_SIZE'),
      DEFAULT_AUDIT_LOG_RETENTION_BATCH_SIZE,
      1,
      MAX_AUDIT_LOG_RETENTION_BATCH_SIZE,
    ),
    maxBatches: parseBoundedInt(
      get('AUDIT_LOG_RETENTION_MAX_BATCHES'),
      DEFAULT_AUDIT_LOG_RETENTION_MAX_BATCHES,
      1,
      MAX_AUDIT_LOG_RETENTION_MAX_BATCHES,
    ),
  };
}

@Injectable()
export class AuditLogRetentionService {
  private readonly logger = new Logger(AuditLogRetentionService.name);
  private running = false;

  constructor(
    @InjectRepository(AuditLog)
    private readonly auditLogRepository: Repository<AuditLog>,
    private readonly configService: ConfigService,
  ) {}

  getPolicy(): AuditLogRetentionPolicy {
    return resolveAuditLogRetentionPolicy((key) => this.configService.get(key));
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async scheduledPurge(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.purgeExpired();
    } catch (error) {
      // Only the error class: query text can contain metadata values.
      this.logger.error(
        `Audit log retention run failed (${error instanceof Error ? error.name : 'UnknownError'})`,
      );
    } finally {
      this.running = false;
    }
  }

  /**
   * Deletes audit entries older than the retention window, in bounded
   * batches, skipping anything under legal hold.
   */
  async purgeExpired(
    options: { now?: Date; dryRun?: boolean } = {},
  ): Promise<AuditLogRetentionRunResult> {
    const policy = this.getPolicy();
    const dryRun = options.dryRun ?? policy.dryRun;
    const base: AuditLogRetentionRunResult = {
      skipped: null,
      dryRun,
      cutoff: null,
      deleted: 0,
      eligible: 0,
      batches: 0,
      truncated: false,
    };

    if (policy.retentionDays === null) {
      return { ...base, skipped: 'disabled' };
    }
    if (policy.legalHold) {
      this.logger.log(
        'Audit log retention skipped: global legal hold is active',
      );
      return { ...base, skipped: 'legal_hold' };
    }

    const now = options.now ?? new Date();
    const cutoff = new Date(
      now.getTime() - policy.retentionDays * 24 * 60 * 60 * 1000,
    );
    const result: AuditLogRetentionRunResult = {
      ...base,
      cutoff: cutoff.toISOString(),
    };

    if (dryRun) {
      result.eligible = await this.auditLogRepository
        .createQueryBuilder('audit_log')
        .where('audit_log.createdAt < :cutoff', { cutoff })
        .andWhere(AUDIT_LOG_NOT_ON_LEGAL_HOLD)
        .getCount();
      this.logger.log(
        `[DRY-RUN] ${result.eligible} audit log entries older than ${result.cutoff} would be purged`,
      );
      return result;
    }

    while (result.batches < policy.maxBatches) {
      const rows: Array<{ id: string }> = await this.auditLogRepository
        .createQueryBuilder('audit_log')
        .select('audit_log.id', 'id')
        .where('audit_log.createdAt < :cutoff', { cutoff })
        .andWhere(AUDIT_LOG_NOT_ON_LEGAL_HOLD)
        .orderBy('audit_log.createdAt', 'ASC')
        .limit(policy.batchSize)
        .getRawMany();

      if (rows.length === 0) break;

      const deletion = await this.auditLogRepository.delete({
        id: In(rows.map((row) => row.id)),
      });
      result.batches += 1;
      result.deleted += deletion.affected ?? rows.length;

      if (rows.length < policy.batchSize) break;
      if (result.batches >= policy.maxBatches) {
        result.truncated = true;
      }
    }

    this.logger.log(
      `Audit log retention purged ${result.deleted} entries older than ${result.cutoff} in ${result.batches} batch(es)${result.truncated ? ' (batch budget reached; remaining rows are purged next run)' : ''}`,
    );
    return result;
  }
}
