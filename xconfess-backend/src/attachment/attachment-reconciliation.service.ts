import { Logger } from '@nestjs/common';
import { AttachmentStatus } from './entities/attachment.entity';

/** Uploads younger than this may still be in flight, so they are never flagged or deleted. */
export const DEFAULT_RECONCILE_GRACE_MS = 24 * 60 * 60 * 1000;

export interface StoredObject {
  key: string;
  lastModified: Date;
}

/** Object storage, abstracted so the reconciler can be tested without a real bucket. */
export interface ObjectStorePort {
  listObjects(): AsyncIterable<StoredObject>;
  exists(key: string): Promise<boolean>;
  remove(key: string): Promise<void>;
}

export interface AttachmentRecord {
  id: string;
  objectKey: string;
  status: AttachmentStatus;
  createdAt: Date;
}

/** Attachment metadata rows, abstracted from the ORM. */
export interface AttachmentRecordsPort {
  listRecords(): Promise<AttachmentRecord[]>;
  markFailed(ids: string[]): Promise<void>;
}

export interface ReconcileOptions {
  /** Dry-run unless this is exactly true. */
  apply?: boolean;
  now?: Date;
  graceMs?: number;
}

/** Aggregate counts only. Object keys and record ids are never logged. */
export interface ReconcileReport {
  mode: 'dry-run' | 'apply';
  scannedRecords: number;
  scannedObjects: number;
  /** Completed rows whose stored object is gone. */
  missingObjects: number;
  /** Stored objects with no owning row. */
  orphanObjects: number;
  /** Candidates left alone because they are inside the grace window. */
  skippedRecent: number;
  /** Failed checks or writes. Each one is skipped, and the run continues. */
  errors: number;
  applied: { recordsMarkedFailed: number; objectsRemoved: number };
}

export class AttachmentReconciliationService {
  private readonly logger = new Logger(AttachmentReconciliationService.name);

  constructor(
    private readonly store: ObjectStorePort,
    private readonly records: AttachmentRecordsPort,
  ) {}

  /**
   * Finds metadata rows whose objects are missing and objects that no row owns. It only changes
   * anything when `apply` is true. Missing objects mark the row FAILED; rows are never deleted here.
   * Orphan objects are removed. Anything younger than the grace window is skipped.
   */
  async reconcile(options: ReconcileOptions = {}): Promise<ReconcileReport> {
    const apply = options.apply === true;
    const now = (options.now ?? new Date()).getTime();
    const grace = options.graceMs ?? DEFAULT_RECONCILE_GRACE_MS;
    const report: ReconcileReport = {
      mode: apply ? 'apply' : 'dry-run',
      scannedRecords: 0,
      scannedObjects: 0,
      missingObjects: 0,
      orphanObjects: 0,
      skippedRecent: 0,
      errors: 0,
      applied: { recordsMarkedFailed: 0, objectsRemoved: 0 },
    };

    const records = await this.records.listRecords();
    report.scannedRecords = records.length;
    const ownedKeys = new Set(records.map((r) => r.objectKey));

    const missingIds: string[] = [];
    for (const record of records) {
      // Only a completed upload should have an object. Other states are in flight or already failed.
      if (record.status !== AttachmentStatus.COMPLETED) continue;
      if (now - record.createdAt.getTime() < grace) {
        report.skippedRecent += 1;
        continue;
      }
      try {
        if (!(await this.store.exists(record.objectKey))) {
          report.missingObjects += 1;
          missingIds.push(record.id);
        }
      } catch {
        report.errors += 1;
      }
    }
    if (apply && missingIds.length > 0) {
      try {
        await this.records.markFailed(missingIds);
        report.applied.recordsMarkedFailed = missingIds.length;
      } catch {
        report.errors += 1;
      }
    }

    for await (const object of this.store.listObjects()) {
      report.scannedObjects += 1;
      if (ownedKeys.has(object.key)) continue;
      if (now - object.lastModified.getTime() < grace) {
        report.skippedRecent += 1;
        continue;
      }
      report.orphanObjects += 1;
      if (apply) {
        try {
          await this.store.remove(object.key);
          report.applied.objectsRemoved += 1;
        } catch {
          report.errors += 1;
        }
      }
    }

    this.logger.log(
      `attachment reconciliation ${report.mode}: records=${report.scannedRecords} objects=${report.scannedObjects} ` +
        `missing=${report.missingObjects} orphans=${report.orphanObjects} skippedRecent=${report.skippedRecent} ` +
        `errors=${report.errors}`,
    );
    return report;
  }
}
