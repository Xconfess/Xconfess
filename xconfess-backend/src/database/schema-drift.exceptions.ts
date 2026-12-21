import type { SchemaDriftException } from './schema-drift';

/**
 * Documented exceptions for the entity <-> schema drift check (#2540).
 *
 * `npm run backend:schema:drift` builds a schema from migrations alone and
 * compares it with the TypeORM entities. Every difference must be fixed or
 * listed here with a reason. Keys are copied exactly from the report.
 *
 * - `intentional`: the schema differs from the entity on purpose.
 * - `known-drift`: drift that was already there when the check was added.
 *   It is real and should be fixed with a migration. Recording it lets CI
 *   block *new* drift now. The list only shrinks: an entry whose drift is
 *   gone is reported as stale and fails the check until it is deleted.
 *
 * Never add a `known-drift` entry for a new change. Write the migration
 * instead. See docs/database-schema-drift.md.
 */

const ANALYTICS_PARTIAL_INDEX =
  'The migration builds this as a partial index (WHERE ... IS NOT NULL) to leave out the many rows without a value; the entity\'s @Index cannot express the predicate. Lookups always filter on a non-null value, and a unique index already ignores NULLs, so behaviour is the same.';

const TABLE_NEVER_MIGRATED =
  'No migration creates this table. Deployed databases got it from TYPEORM_SYNCHRONIZE before migrations existed (then baselined by scripts/render-prestart.js), so a database built only from migrations lacks it. Fix: a create-table migration.';

const LEGACY_REPORTS_TABLE =
  'On an empty database CreateReportsTable1780000000000 sorts first and creates the legacy reports table (integer ids, created_at, old enum values, varchar(64) NOT NULL idempotency_key). CreateReportsAndAuditLogs2025010100000 then finds the table and does nothing, and earlier-sorting ALTERs skip. Fix: one migration that converts reports to the entity shape.';

const UNLOADED_MIGRATION_DIR =
  'Added only by a migration in src/database/migrations/, a directory that neither data-source.ts nor src/config/database.config.ts loads, so it never runs. Fix: re-create the migration under src/migrations/.';

const SKIPPED_BY_MIGRATION_ORDER =
  'Added by a migration with a 14-digit class timestamp, which TypeORM orders before the migration that creates the table. It skips itself when the table is missing, so an empty database never gets the change. Fix: re-apply it in a later migration, as ReapplyOutOfOrderMigrations2026121700000 does for four others.';

const ENTITY_ONLY_CHANGE =
  'Declared on the entity, but no migration adds it (deployed databases got it from TYPEORM_SYNCHRONIZE). Fix: add a migration.';

const MESSAGES_INTEGER_FKS =
  'CreateMessagesTable2025062700000 creates integer senderId/confessionId, but the entities reference uuid primary keys (anonymous_user.id, anonymous_confessions.id). Fix: a migration that converts the columns.';

const AUDIT_LOGS_SHAPE =
  'CreateReportsAndAuditLogs2025010100000 creates audit_logs with a shape the AuditLog entity has since moved away from (timestamp vs timestamptz, unbounded vs varchar(45), NOT NULL admin_id). Fix: an ALTER TABLE migration.';

const AUDIT_ACTION_VALUES =
  'The AuditActionType enum gained values, but on an empty database no ALTER TYPE ... ADD VALUE migration adds them to audit_logs_action_enum. Fix: one migration that adds every missing value.';

const ANALYTICS_TIMESTAMPTZ =
  'The analytics_events migration uses timestamptz for created_at; the entity\'s @CreateDateColumn has no type, so it declares timestamp. Fix: set type: timestamptz on the entity (the column is already timestamptz).';

const CONFESSION_TAGS_NOT_NULL =
  'The confession_tags migration makes the join columns NOT NULL (correct for a join table); the entity\'s relations do not set nullable: false. Fix: set nullable: false on the entity relations.';


function entries(
  category: SchemaDriftException['category'],
  reason: string,
  keys: string[],
): SchemaDriftException[] {
  return keys.map((key) => ({ key, category, reason }));
}


export const SCHEMA_DRIFT_EXCEPTIONS: readonly SchemaDriftException[] = [
  ...entries('intentional', ANALYTICS_PARTIAL_INDEX, [
    'missing_unique:analytics_events(idempotency_key)',
    'missing_index:analytics_events(actor_id,occurred_at)',
    'missing_index:analytics_events(event_name,tx_hash)',
  ]),
  ...entries('known-drift', TABLE_NEVER_MIGRATED, [
    'missing_table:anonymous_confessions',
    'missing_table:anonymous_user',
    'missing_table:attachments',
    'missing_table:bookmarks',
    'missing_table:comments',
    'missing_table:confession_drafts',
    'missing_table:export_chunks',
    'missing_table:export_requests',
    'missing_table:moderation_logs',
    'missing_table:moderation_note_templates',
    'missing_table:notification_preferences',
    'missing_table:notification_templates',
    'missing_table:notifications',
    'missing_table:outbox_events',
    'missing_table:password_resets',
    'missing_table:reaction',
    'missing_table:saved_searches',
    'missing_table:search_history',
    'missing_table:stellar_anchors',
    'missing_table:template_versions',
    'missing_table:user',
  ]),
  ...entries('known-drift', LEGACY_REPORTS_TABLE, [
    'missing_column:reports.anonymous_reporter_id',
    'missing_column:reports.createdAt',
    'missing_column:reports.reason',
    'missing_column:reports.resolution_reason',
    'missing_column:reports.resolved_at',
    'missing_column:reports.resolved_by',
    'missing_column:reports.template_id',
    'missing_column:reports.updatedAt',
    'type_mismatch:reports.confession_id',
    'type_mismatch:reports.id',
    'type_mismatch:reports.idempotency_key',
    'nullability_mismatch:reports.idempotency_key',
    'enum_values_missing:reports.type',
    'missing_index:reports(createdAt)',
  ]),
  ...entries('known-drift', UNLOADED_MIGRATION_DIR, [
    'missing_column:messages.rate_limit_window',
    'missing_column:messages.throttle_key',
    'missing_column:reports.priority',
    'missing_column:reports.priority_calculated_at',
    'missing_column:reports.priority_reason',
    'missing_column:tips.confirmed_at',
    'missing_column:tips.expiry_block_height',
    'missing_column:tips.failed_at',
    'missing_column:tips.failure_reason',
    'missing_column:tips.ledger_sequence',
    'missing_column:tips.soroban_metadata',
    'missing_column:tips.submission_status',
    'missing_column:tips.submitted_at',
  ]),
  ...entries('known-drift', SKIPPED_BY_MIGRATION_ORDER, [
    'missing_column:audit_logs.request_id',
    'missing_column:tips.idempotency_key',
    'missing_column:tips.last_chain_status',
    'missing_column:tips.last_checked_at',
    'missing_column:tips.locked_at',
    'missing_column:tips.locked_by',
    'missing_column:tips.processing_lock',
    'missing_column:tips.reconciliation_metadata',
    'missing_column:tips.retry_count',
    'missing_unique:tips(idempotency_key)',
    'missing_index:audit_logs(request_id)',
  ]),
  ...entries('known-drift', ENTITY_ONLY_CHANGE, [
    'missing_column:feature_flags.lastChangedAt',
    'missing_column:feature_flags.lastChangedBy',
    'missing_column:feature_flags.rollbackMetadata',
    'missing_column:messages.authorReadAt',
    'missing_column:messages.deliveredAt',
    'missing_column:messages.deliveryStatus',
    'missing_column:messages.readAt',
    'missing_column:messages.senderReadAt',
    'missing_column:messages.updatedAt',
    'missing_column:moderation_comments.moderatedById',
    'missing_column:tips.rejection_reason',
    'missing_column:tips.verification_status',
    'missing_column:tips.verified_at',
  ]),
  ...entries('known-drift', MESSAGES_INTEGER_FKS, [
    'type_mismatch:messages.confessionId',
    'type_mismatch:messages.senderId',
  ]),
  ...entries('known-drift', AUDIT_LOGS_SHAPE, [
    'type_mismatch:audit_logs.createdAt',
    'type_mismatch:audit_logs.ip_address',
    'nullability_mismatch:audit_logs.admin_id',
  ]),
  ...entries('known-drift', AUDIT_ACTION_VALUES, [
    'enum_values_missing:audit_logs.action',
  ]),
  ...entries('known-drift', ANALYTICS_TIMESTAMPTZ, [
    'type_mismatch:analytics_events.created_at',
  ]),
  ...entries('known-drift', CONFESSION_TAGS_NOT_NULL, [
    'nullability_mismatch:confession_tags.confession_id',
    'nullability_mismatch:confession_tags.tag_id',
  ]),
];

