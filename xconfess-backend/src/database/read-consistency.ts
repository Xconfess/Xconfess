import { DataSource, QueryRunner } from 'typeorm';

/**
 * Read-after-write policy for replicated reads.
 *
 * Replicas can lag the primary, so a client can miss a write it just made. Reads that must reflect a
 * write the same client made (the thread after sending, read receipts, delete confirmations) must go
 * to the primary. All other reads can use replicas.
 *
 * Use `primaryQueryRunner` for those reads and release the runner when done.
 */
export function primaryQueryRunner(dataSource: DataSource): QueryRunner {
  return dataSource.createQueryRunner('master');
}
