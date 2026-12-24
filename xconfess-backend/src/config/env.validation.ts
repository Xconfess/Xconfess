import * as Joi from 'joi';
import { findStellarNetworkConfigIssues } from './stellar-network.validation';

const productionLike = Joi.valid('production', 'staging');
const productionHexKey = Joi.string()
  .hex()
  .length(64)
  .invalid('0000000000000000000000000000000000000000000000000000000000000000');

/**
 * Centralized environment-variable validation schema.
 *
 * Called by ConfigModule.forRoot() at bootstrap.
 * If any required variable is missing or invalid the app exits
 * immediately with an actionable error message.
 */
export const envValidationSchema = Joi.object({
  // â”€â”€ Core â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  NODE_ENV: Joi.string()
    .valid('development', 'dev', 'local', 'production', 'test', 'ci', 'staging')
    .default('development'),
  APP_ENV: Joi.string().optional(),
  PORT: Joi.number().port().default(3000),

  // â”€â”€ Database â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  DB_HOST: Joi.string().required().messages({
    'any.required': 'DB_HOST is required â€“ set the PostgreSQL hostname.',
  }),
  DB_PORT: Joi.number().port().default(5432),
  DB_USERNAME: Joi.string().required().messages({
    'any.required': 'DB_USERNAME is required â€“ set the PostgreSQL user.',
  }),
  DB_PASSWORD: Joi.string().required().allow('').messages({
    'any.required': 'DB_PASSWORD is required â€“ set the PostgreSQL password.',
  }),
  DB_NAME: Joi.string().required().messages({
    'any.required': 'DB_NAME is required â€“ set the PostgreSQL database name.',
  }),
  DB_READ_HOST: Joi.string().optional(),
  DB_READ_PORT: Joi.number().port().optional(),
  TYPEORM_SYNCHRONIZE: Joi.string()
    .valid('true', 'false', '1', '0', 'yes', 'no', 'on', 'off')
    .optional(),
  TYPEORM_ALLOW_PRODUCTION_SYNCHRONIZE: Joi.string()
    .valid('true', 'false', '1', '0', 'yes', 'no', 'on', 'off')
    .optional(),
  TYPEORM_MIGRATIONS_RUN: Joi.string()
    .valid('true', 'false', '1', '0', 'yes', 'no', 'on', 'off')
    .optional(),
  TYPEORM_BASELINE_EXISTING_SCHEMA: Joi.string()
    .valid('true', 'false', '1', '0', 'yes', 'no', 'on', 'off')
    .optional(),
  /** How long a booting instance waits for another to finish migrations. */
  MIGRATION_LOCK_TIMEOUT_MS: Joi.number().integer().min(1000).optional(),

  // ---- Auth ----
  JWT_SECRET: Joi.string().min(32).required().messages({
    'any.required':
      'JWT_SECRET is required - generate a strong random string (e.g. `openssl rand -base64 48`).',
    'string.min':
      'JWT_SECRET must be at least 32 characters long for production-strength signing.',
  }),

  // ---- App / URLs ----
  APP_SECRET: Joi.string()
    .min(32)
    .when('NODE_ENV', {
      is: Joi.valid('production', 'staging'),
      then: Joi.required(),
      otherwise: Joi.optional(),
    })
    .messages({
      'any.required':
        'APP_SECRET is required in production and staging - generate a strong random string (e.g. `openssl rand -base64 48`).',
      'string.min':
        'APP_SECRET must be at least 32 characters long for production-strength security.',
    }),
  BACKEND_URL: Joi.string().uri().optional(),
  FRONTEND_URL: Joi.string().default('http://localhost:3000'),
  // Comma-separated browser origins allowed to make credentialed requests.
  // Wildcards are rejected: credentials plus "*" would let any site read
  // authenticated responses.
  CORS_ALLOWED_ORIGINS: Joi.string()
    .optional()
    .custom((value: string, helpers) => {
      const origins = value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);

      if (origins.includes('*')) {
        return helpers.error('any.invalid');
      }

      return value;
    }, 'CORS origin allowlist')
    .messages({
      'any.invalid':
        'CORS_ALLOWED_ORIGINS must list explicit origins; "*" cannot be used because credentialed requests are enabled.',
    }),

  // â”€â”€ Encryption â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  CONFESSION_ENCRYPTION_KEY: productionHexKey.required().messages({
    'string.length':
      'CONFESSION_ENCRYPTION_KEY must be exactly 64 characters (32-byte hex).',
    'string.hex':
      'CONFESSION_ENCRYPTION_KEY must be a valid hexadecimal string.',
    'any.invalid':
      'CONFESSION_ENCRYPTION_KEY cannot be the all-zero development placeholder.',
    'any.required':
      'CONFESSION_ENCRYPTION_KEY is required for confession security.',
  }),
  ENCRYPTION_CURRENT_KEY_VERSION: Joi.string()
    .pattern(/^v\d+$/)
    .default('v1')
    .messages({
      'string.pattern.base':
        'ENCRYPTION_CURRENT_KEY_VERSION must look like v1, v2, etc.',
    }),
  ENCRYPTION_MASTER_KEY_v1: productionHexKey.required().messages({
    'string.length':
      'ENCRYPTION_MASTER_KEY_v1 must be exactly 64 characters (32-byte hex).',
    'string.hex': 'ENCRYPTION_MASTER_KEY_v1 must be a valid hexadecimal string.',
    'any.invalid':
      'ENCRYPTION_MASTER_KEY_v1 cannot be the all-zero development placeholder.',
    'any.required':
      'ENCRYPTION_MASTER_KEY_v1 is required for envelope encryption.',
  }),

  // â”€â”€ Stellar â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  STELLAR_FEATURES_ENABLED: Joi.string()
    .valid('true', 'false')
    .default('false'),
  STELLAR_NETWORK: Joi.string().valid('testnet', 'mainnet').default('testnet'),
  ENABLE_TESTNET_FUNDING: Joi.boolean().truthy('true').falsy('false').default(false),
  STELLAR_HORIZON_URL: Joi.string()
    .uri()
    .default('https://horizon-testnet.stellar.org'),
  STELLAR_SOROBAN_RPC_URL: Joi.string()
    .uri()
    .default('https://soroban-rpc-testnet.stellar.org'),
  // Bounded timeout and retry policy for Horizon/Soroban network calls.
  STELLAR_CALL_TIMEOUT_MS: Joi.number().integer().min(100).max(120000).default(10000),
  STELLAR_CALL_MAX_ATTEMPTS: Joi.number().integer().min(1).max(5).default(3),
  STELLAR_CALL_RETRY_BASE_DELAY_MS: Joi.number().integer().min(0).max(60000).default(250),
  STELLAR_CALL_RETRY_MAX_DELAY_MS: Joi.number().integer().min(0).max(60000).default(2000),
  STELLAR_CALL_SUBMIT_RETRY_ENABLED: Joi.string()
    .valid('true', 'false')
    .default('false'),
  DEPLOYMENT_METADATA_PATH: Joi.string().optional(),
  CONFESSION_ANCHOR_CONTRACT_ID: Joi.string().when(
    'STELLAR_FEATURES_ENABLED',
    {
      is: 'true',
      then: Joi.required(),
      otherwise: Joi.optional(),
    },
  ),
  REPUTATION_BADGES_CONTRACT_ID: Joi.string().when(
    'STELLAR_FEATURES_ENABLED',
    {
      is: 'true',
      then: Joi.required(),
      otherwise: Joi.optional(),
    },
  ),
  TIPPING_SYSTEM_CONTRACT_ID: Joi.string().when('STELLAR_FEATURES_ENABLED', {
    is: 'true',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  STELLAR_SERVER_SECRET: Joi.string()
    .pattern(/^S[A-Z2-7]{55}$/)
    .when('STELLAR_FEATURES_ENABLED', {
      is: 'true',
      then: Joi.when('NODE_ENV', {
        is: productionLike,
        then: Joi.required(),
        otherwise: Joi.optional(),
      }),
      otherwise: Joi.optional(),
    })
    .messages({
      'string.pattern.base':
        'STELLAR_SERVER_SECRET must be a valid Stellar secret seed starting with S.',
      'any.required':
        'STELLAR_SERVER_SECRET is required when Stellar features are enabled in production.',
    }),

  // â”€â”€ Tipping SLA â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  TIP_VERIFICATION_STALE_THRESHOLD_MINUTES: Joi.number().min(1).default(30),

  // â”€â”€ Email (primary) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  MAIL_HOST: Joi.string().default('smtp.ethereal.email'),
  MAIL_PORT: Joi.number().port().default(587),
  MAIL_SECURE: Joi.string().valid('true', 'false').default('false'),
  MAIL_USER: Joi.string().allow('').default(''),
  MAIL_PASSWORD: Joi.string().allow('').default(''),
  MAIL_FROM: Joi.string().default('noreply@xconfess.app'),
  MAIL_TEST_USER: Joi.string().optional(),
  MAIL_TEST_PASS: Joi.string().optional(),

  // â”€â”€ Email (fallback) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  MAIL_FALLBACK_HOST: Joi.string().optional(),
  MAIL_FALLBACK_PORT: Joi.number().port().default(587),
  MAIL_FALLBACK_SECURE: Joi.string().valid('true', 'false').default('false'),
  MAIL_FALLBACK_USER: Joi.string().allow('').optional(),
  MAIL_FALLBACK_PASSWORD: Joi.string().allow('').optional(),
  MAIL_FALLBACK_FROM: Joi.string().optional(),

  // â”€â”€ Email templates / SLO â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  EMAIL_WELCOME_CANARY_WEIGHT: Joi.number().min(0).max(100).default(0),
  EMAIL_ROLLOUT_KILLSWITCH: Joi.string()
    .valid('true', 'false')
    .default('false'),
  EMAIL_TEMPLATE_SLO_WINDOW_MINUTES: Joi.number().default(15),
  EMAIL_TEMPLATE_SLO_ACTIVE_MAX_ERROR_RATE_PERCENT: Joi.number().default(5),
  EMAIL_TEMPLATE_SLO_ACTIVE_MAX_P95_LATENCY_MS: Joi.number().default(1200),
  EMAIL_TEMPLATE_SLO_ACTIVE_MIN_SAMPLE_SIZE: Joi.number().default(20),
  EMAIL_TEMPLATE_SLO_ACTIVE_ALERT_AFTER_BREACHES: Joi.number().default(2),
  EMAIL_TEMPLATE_SLO_CANARY_MAX_ERROR_RATE_PERCENT: Joi.number().default(2),
  EMAIL_TEMPLATE_SLO_CANARY_MAX_P95_LATENCY_MS: Joi.number().default(900),
  EMAIL_TEMPLATE_SLO_CANARY_MIN_SAMPLE_SIZE: Joi.number().default(10),
  EMAIL_TEMPLATE_SLO_CANARY_ALERT_AFTER_BREACHES: Joi.number().default(1),

  // â”€â”€ Circuit breaker â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  CB_FAILURE_THRESHOLD: Joi.number().default(3),
  CB_COOLDOWN_SECONDS: Joi.number().default(60),
  CB_PROBE_SUCCESS_THRESHOLD: Joi.number().default(2),

  // â”€â”€ Throttle / Rate limit â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  THROTTLE_TTL: Joi.number().default(900),
  THROTTLE_LIMIT: Joi.number().default(100),
  RATE_LIMIT_POST_MAX: Joi.number().default(5),
  RATE_LIMIT_POST_WINDOW: Joi.number().default(60),
  RATE_LIMIT_GET_MAX: Joi.number().default(50),
  RATE_LIMIT_GET_WINDOW: Joi.number().default(60),
  NOTIFICATION_DEDUPE_TTL_SECONDS: Joi.number().default(60),
  SEARCH_QUERY_TIMEOUT_MS: Joi.number().integer().min(100).max(60000).default(5000),
  // WebSocket admission limits (#2392)
  WS_MAX_CONNECTIONS_GLOBAL: Joi.number().integer().min(1).default(5000),
  WS_MAX_CONNECTIONS_PER_USER: Joi.number().integer().min(1).default(5),
  // Notification fanout backpressure (#2393)
  NOTIFICATION_FANOUT_CONCURRENCY: Joi.number().integer().min(1).default(10),
  NOTIFICATION_FANOUT_MAX_QUEUE: Joi.number().integer().min(1).default(1000),
  ANALYTICS_ENABLED: Joi.string().valid('true', 'false').default('true'),
  ANALYTICS_RETENTION_DAYS: Joi.number().min(1).default(365),
  ANALYTICS_CLEANUP_BATCH_SIZE: Joi.number().integer().min(1).max(5000).default(5000),
  ANALYTICS_CLEANUP_MAX_BATCHES: Joi.number().integer().min(1).max(100).default(100),
  RATE_LIMIT_ACCOUNT_RECOVERY_MAX: Joi.number().integer().min(1).default(3),
  RATE_LIMIT_ACCOUNT_RECOVERY_WINDOW: Joi.number().integer().min(1).default(300),
  // Keys the one-way pseudonyms stored in analytics_events.actor_id (Issue #2281).
  // Optional: falls back to a key derived from JWT_SECRET.
  ANALYTICS_ACTOR_PSEUDONYM_SECRET: Joi.string().min(32).optional(),
  TRACTION_CACHE_TTL_SECONDS: Joi.number().min(1).max(3600).default(60),
  TRACTION_EXCLUDED_USER_IDS: Joi.string()
    .allow('')
    .pattern(/^\d+(,\d+)*$/)
    .default(''),
  TRACTION_EXCLUDED_ANONYMOUS_USER_IDS: Joi.string()
    .allow('')
    .pattern(/^[A-Za-z0-9:_-]+(,[A-Za-z0-9:_-]+)*$/)
    .default(''),
  TRACTION_EXCLUDED_ACTOR_IDS: Joi.string()
    .allow('')
    .pattern(/^[A-Za-z0-9:_-]+(,[A-Za-z0-9:_-]+)*$/)
    .default(''),

  // â”€â”€ DLQ retention â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  DLQ_RETENTION_DAYS: Joi.number().default(14),
  DLQ_CLEANUP_BATCH_SIZE: Joi.number().default(100),
  DLQ_CLEANUP_DRY_RUN: Joi.string().valid('true', 'false').default('false'),

  // -- Export retention cleanup --
  EXPORT_RETENTION_DAYS: Joi.number().min(1).default(7),
  EXPORT_AUDIT_CLEANUP_ACTIONS: Joi.string().valid('true', 'false').default('true'),
  EXPORT_CLEANUP_DRY_RUN: Joi.string().valid('true', 'false').default('false'),

  // â”€â”€ DLQ automatic replay (optional) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  DLQ_AUTO_REPLAY_ENABLED: Joi.string().valid('true', 'false').default('false'),
  DLQ_AUTO_REPLAY_INTERVAL_MS: Joi.number().default(1800000), // 30 min
  DLQ_AUTO_REPLAY_LOOKBACK_MINUTES: Joi.number().default(15),
  DLQ_AUTO_REPLAY_MAX_JOBS_PER_RUN: Joi.number().default(50),

  // â”€â”€ Redis queue health â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  REDIS_QUEUE_LATENCY_THRESHOLD_MS: Joi.number().default(250),

  // ---- Comment module (Issue #2122) ----
  // Maximum nesting depth for comment replies. A top-level comment has
  // depth 0; its direct reply has depth 1, etc. The default of 1 keeps
  // the historic "replies to replies are rejected" behaviour; raise it
  // to allow deeper threads.
  COMMENT_MAX_NESTING_DEPTH: Joi.number().integer().min(0).default(1),

  // ---- Attachments (Issue #2123) ----
  // Pre-storage metadata validation applied to POST /attachments. See
  // src/attachment/attachment-validation.service.ts for the three checks
  // (size ceiling, MIME allowlist, extension-vs-MIME consistency).
  ATTACHMENT_MAX_SIZE_BYTES: Joi.number()
    .integer()
    .min(1)
    .default(10 * 1024 * 1024),
  ATTACHMENT_ALLOWED_MIME_TYPES: Joi.string()
    .default('image/jpeg,image/png,image/webp,image/gif,application/pdf'),

  // ---- Confession submission abuse throttle (Issue #2121) ----
  // Window and ceiling for POST /confessions. Separate from the global
  // THROTTLE_* envelope so an operator can tighten this path without
  // narrowing the entire API. The underlying tracker is the in-memory
  // ThrottlerGuard default (IP-keyed); the IP is not persisted or
  // returned to clients.
  CONFESSION_SUBMIT_TTL_MS: Joi.number().integer().min(1).default(60_000),
  CONFESSION_SUBMIT_LIMIT: Joi.number().integer().min(1).default(10),
})
  // Cross-field Stellar contract/network consistency (Issue #2280).
  .custom((value: Record<string, unknown>, helpers) => {
    const issues = findStellarNetworkConfigIssues(value);
    if (issues.length > 0) {
      return helpers.message({
        custom: `Stellar network configuration is invalid: ${issues.join(' ')}`,
      });
    }
    return value;
  })
  .options({ allowUnknown: true, abortEarly: false });
