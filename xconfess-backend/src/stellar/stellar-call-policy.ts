/**
 * Bounded timeout, retry and backoff policy for Stellar Horizon and Soroban
 * RPC calls.
 *
 * Design goals
 *  - Testnet is always the safe default when the network is not configured.
 *  - Every network call is bounded by a per-attempt timeout.
 *  - Only transient failures are retried. Permanent failures, network
 *    mismatches and caller cancellations fail immediately with an actionable
 *    diagnostic.
 *  - Submit calls are NOT retried automatically by default because a timeout
 *    after submission may mean the transaction was already accepted.
 *  - Metrics use closed, bounded label sets (no raw URLs, error messages or
 *    secrets).
 *  - Failure messages are redacted before they can reach logs or callers.
 */

import { redactSecretStrings } from '../utils/redact-secrets';

export const STELLAR_CALL_NETWORKS = [
  'testnet',
  'mainnet',
  'futurenet',
] as const;
export type StellarCallNetwork = (typeof STELLAR_CALL_NETWORKS)[number];

export const STELLAR_CALL_METRIC_NETWORKS = [
  ...STELLAR_CALL_NETWORKS,
  'unknown',
] as const;
export type StellarCallMetricNetwork =
  (typeof STELLAR_CALL_METRIC_NETWORKS)[number];

export const STELLAR_CALL_OPERATIONS = [
  'read',
  'submit',
  'anchor',
  'tip',
  'balance',
  'verify',
  'other',
] as const;
export type StellarCallOperation = (typeof STELLAR_CALL_OPERATIONS)[number];

export const STELLAR_CALL_OUTCOMES = [
  'success',
  'retry',
  'transient_failure',
  'permanent_failure',
  'network_mismatch',
  'cancelled',
] as const;
export type StellarCallOutcome = (typeof STELLAR_CALL_OUTCOMES)[number];

export const STELLAR_FAILURE_REASONS = [
  'none',
  'timeout',
  'network_reset',
  'connection_refused',
  'dns',
  'network_unreachable',
  'http_429',
  'http_5xx',
  'http_4xx',
  'service_unavailable',
  'contract_rejected',
  'network_mismatch',
  'cancelled',
  'unknown',
] as const;
export type StellarFailureReason = (typeof STELLAR_FAILURE_REASONS)[number];

export const STELLAR_ATTEMPT_BUCKETS = ['1', '2', '3+'] as const;
export type StellarAttemptBucket = (typeof STELLAR_ATTEMPT_BUCKETS)[number];

export interface StellarCallMetricLabels {
  network: StellarCallMetricNetwork;
  operation: StellarCallOperation;
  outcome: StellarCallOutcome;
  reason: StellarFailureReason;
  attempt: StellarAttemptBucket;
}

export interface StellarCallMetricSnapshot extends StellarCallMetricLabels {
  count: number;
}

/**
 * In-memory bounded-label metric tracker. It never stores raw endpoints,
 * error messages, transaction hashes or any credentials.
 */
export class StellarCallMetrics {
  private readonly counters = new Map<
    string,
    { labels: StellarCallMetricLabels; count: number }
  >();

  record(labels: StellarCallMetricLabels): void {
    const normalized: StellarCallMetricLabels = {
      network: normalizeMetricNetwork(labels.network),
      operation: normalizeOperation(labels.operation),
      outcome: normalizeOutcome(labels.outcome),
      reason: normalizeReason(labels.reason),
      attempt: normalizeAttemptBucket(labels.attempt),
    };
    const key = [
      normalized.network,
      normalized.operation,
      normalized.outcome,
      normalized.reason,
      normalized.attempt,
    ].join('|');
    const existing = this.counters.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      this.counters.set(key, { labels: normalized, count: 1 });
    }
  }

  getSnapshot(): StellarCallMetricSnapshot[] {
    return Array.from(this.counters.values()).map(({ labels, count }) => ({
      ...labels,
      count,
    }));
  }

  reset(): void {
    this.counters.clear();
  }
}

export type StellarCallFailureCategory =
  | 'transient'
  | 'permanent'
  | 'network_mismatch'
  | 'cancelled';

export interface StellarFailureClassification {
  category: StellarCallFailureCategory;
  reason: StellarFailureReason;
  retryable: boolean;
  statusCode?: number;
  retryAfterMs?: number;
}

export type StellarCallErrorCode =
  | 'STELLAR_TIMEOUT'
  | 'STELLAR_TRANSIENT_FAILURE'
  | 'STELLAR_PERMANENT_FAILURE'
  | 'STELLAR_NETWORK_MISMATCH'
  | 'STELLAR_CANCELLED';

export interface StellarCallErrorInput {
  code: StellarCallErrorCode;
  reason: StellarFailureReason;
  message: string;
  diagnostic: string;
  retryable: boolean;
  attempts: number;
  statusCode?: number;
  retryAfterMs?: number;
}

/**
 * Sanitized error surfaced to callers and logs. The message and diagnostic
 * never contain Stellar secret seeds, signing material or PIN-like fields.
 */
export class StellarCallError extends Error {
  readonly code: StellarCallErrorCode;
  readonly reason: StellarFailureReason;
  readonly diagnostic: string;
  readonly retryable: boolean;
  readonly attempts: number;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(input: StellarCallErrorInput) {
    super(sanitizeFailureMessage(input.message));
    this.name = 'StellarCallError';
    this.code = input.code;
    this.reason = input.reason;
    this.diagnostic = sanitizeFailureMessage(input.diagnostic);
    this.retryable = input.retryable;
    this.attempts = input.attempts;
    this.statusCode = input.statusCode;
    this.retryAfterMs = input.retryAfterMs;
  }
}

export interface StellarCallPolicy {
  /** Active network. Defaults to testnet. */
  network: StellarCallNetwork;
  /** Per-attempt timeout in milliseconds. */
  timeoutMs: number;
  /** Total attempts including the first one (1..5). */
  maxAttempts: number;
  /** Base delay for exponential backoff in milliseconds. */
  baseDelayMs: number;
  /** Maximum delay for exponential backoff in milliseconds. */
  maxDelayMs: number;
  /** Whether submit operations may be retried automatically. */
  submitRetryEnabled: boolean;
}

export const DEFAULT_STELLAR_CALL_POLICY: Readonly<StellarCallPolicy> =
  Object.freeze({
    network: 'testnet',
    timeoutMs: 10_000,
    maxAttempts: 3,
    baseDelayMs: 250,
    maxDelayMs: 2_000,
    submitRetryEnabled: false,
  });

export const STELLAR_CALL_POLICY_LIMITS = Object.freeze({
  timeoutMs: { min: 100, max: 120_000 },
  maxAttempts: { min: 1, max: 5 },
  baseDelayMs: { min: 0, max: 60_000 },
  maxDelayMs: { min: 0, max: 60_000 },
});

export type EnvReader = (key: string) => string | undefined;

function firstDefined(
  getEnv: EnvReader,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = getEnv(key);
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value);
    }
  }
  return undefined;
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

/**
 * Normalize a configured network. Missing or unrecognized values fall back to
 * testnet so an incomplete configuration cannot accidentally target mainnet.
 */
export function normalizeStellarCallNetwork(
  input: string | undefined,
): StellarCallNetwork {
  const normalized = (input ?? '').trim().toLowerCase();
  if (normalized === 'mainnet' || normalized === 'public') {
    return 'mainnet';
  }
  if (normalized === 'futurenet') {
    return 'futurenet';
  }
  return 'testnet';
}

export function loadStellarCallPolicy(
  getEnv: EnvReader = (key) => process.env[key],
): StellarCallPolicy {
  const network = normalizeStellarCallNetwork(getEnv('STELLAR_NETWORK'));

  const timeoutRaw = firstDefined(getEnv, [
    'STELLAR_CALL_TIMEOUT_MS',
    'STELLAR_RPC_TIMEOUT_MS',
    'STELLAR_HORIZON_TIMEOUT_MS',
    'STELLAR_RPC_REQUEST_TIMEOUT_MS',
  ]);
  const attemptsRaw = firstDefined(getEnv, [
    'STELLAR_CALL_MAX_ATTEMPTS',
    'STELLAR_RPC_MAX_FAILOVER_ATTEMPTS',
  ]);
  const baseDelayRaw = firstDefined(getEnv, [
    'STELLAR_CALL_RETRY_BASE_DELAY_MS',
    'STELLAR_RPC_RETRY_BACKOFF_MS',
    'STELLAR_RPC_RETRY_BASE_DELAY_MS',
  ]);
  const maxDelayRaw = firstDefined(getEnv, [
    'STELLAR_CALL_RETRY_MAX_DELAY_MS',
    'STELLAR_RPC_RETRY_MAX_DELAY_MS',
  ]);

  const timeoutMs = parseBoundedInt(
    timeoutRaw,
    DEFAULT_STELLAR_CALL_POLICY.timeoutMs,
    STELLAR_CALL_POLICY_LIMITS.timeoutMs.min,
    STELLAR_CALL_POLICY_LIMITS.timeoutMs.max,
  );
  const maxAttempts = parseBoundedInt(
    attemptsRaw,
    DEFAULT_STELLAR_CALL_POLICY.maxAttempts,
    STELLAR_CALL_POLICY_LIMITS.maxAttempts.min,
    STELLAR_CALL_POLICY_LIMITS.maxAttempts.max,
  );
  const baseDelayMs = parseBoundedInt(
    baseDelayRaw,
    DEFAULT_STELLAR_CALL_POLICY.baseDelayMs,
    STELLAR_CALL_POLICY_LIMITS.baseDelayMs.min,
    STELLAR_CALL_POLICY_LIMITS.baseDelayMs.max,
  );
  const parsedMaxDelayMs = parseBoundedInt(
    maxDelayRaw,
    DEFAULT_STELLAR_CALL_POLICY.maxDelayMs,
    STELLAR_CALL_POLICY_LIMITS.maxDelayMs.min,
    STELLAR_CALL_POLICY_LIMITS.maxDelayMs.max,
  );

  return {
    network,
    timeoutMs,
    maxAttempts,
    baseDelayMs,
    maxDelayMs: Math.max(baseDelayMs, parsedMaxDelayMs),
    submitRetryEnabled: parseBoolean(
      getEnv('STELLAR_CALL_SUBMIT_RETRY_ENABLED'),
      DEFAULT_STELLAR_CALL_POLICY.submitRetryEnabled,
    ),
  };
}

export function resolveStellarCallPolicy(
  policy?: Partial<StellarCallPolicy>,
): StellarCallPolicy {
  const merged = { ...DEFAULT_STELLAR_CALL_POLICY, ...(policy ?? {}) };
  const timeoutMs = parseBoundedInt(
    String(merged.timeoutMs),
    DEFAULT_STELLAR_CALL_POLICY.timeoutMs,
    STELLAR_CALL_POLICY_LIMITS.timeoutMs.min,
    STELLAR_CALL_POLICY_LIMITS.timeoutMs.max,
  );
  const maxAttempts = parseBoundedInt(
    String(merged.maxAttempts),
    DEFAULT_STELLAR_CALL_POLICY.maxAttempts,
    STELLAR_CALL_POLICY_LIMITS.maxAttempts.min,
    STELLAR_CALL_POLICY_LIMITS.maxAttempts.max,
  );
  const baseDelayMs = parseBoundedInt(
    String(merged.baseDelayMs),
    DEFAULT_STELLAR_CALL_POLICY.baseDelayMs,
    STELLAR_CALL_POLICY_LIMITS.baseDelayMs.min,
    STELLAR_CALL_POLICY_LIMITS.baseDelayMs.max,
  );
  const maxDelayMs = parseBoundedInt(
    String(merged.maxDelayMs),
    DEFAULT_STELLAR_CALL_POLICY.maxDelayMs,
    STELLAR_CALL_POLICY_LIMITS.maxDelayMs.min,
    STELLAR_CALL_POLICY_LIMITS.maxDelayMs.max,
  );
  return {
    network: normalizeStellarCallNetwork(merged.network),
    timeoutMs,
    maxAttempts,
    baseDelayMs,
    maxDelayMs: Math.max(baseDelayMs, maxDelayMs),
    submitRetryEnabled: Boolean(merged.submitRetryEnabled),
  };
}

// ---------------------------------------------------------------------------
// Network detection / mismatch validation
// ---------------------------------------------------------------------------

export function detectStellarNetworkFromUrl(
  url: string | undefined,
): StellarCallNetwork | 'unknown' {
  if (!url) {
    return 'unknown';
  }
  const lower = url.toLowerCase();
  if (lower.includes('futurenet')) {
    return 'futurenet';
  }
  if (
    lower.includes('testnet') ||
    lower.includes('sandbox') ||
    lower.includes('horizon-testnet') ||
    lower.includes('soroban-rpc-testnet')
  ) {
    return 'testnet';
  }
  if (
    lower.includes('horizon.stellar.org') ||
    lower.includes('soroban-rpc.stellar.org') ||
    lower.includes('mainnet') ||
    lower.includes('public')
  ) {
    return 'mainnet';
  }
  return 'unknown';
}

export interface StellarNetworkCompatibilityInput {
  network?: string;
  horizonUrl?: string;
  sorobanRpcUrl?: string;
  contractNetwork?: string;
}

/**
 * Validate that configured endpoints/contract metadata belong to the same
 * network. Missing network defaults to testnet. Throws a sanitized
 * StellarCallError with code STELLAR_NETWORK_MISMATCH on conflict.
 */
export function assertStellarNetworkCompatibility(
  input: StellarNetworkCompatibilityInput,
): StellarCallNetwork {
  const expected = normalizeStellarCallNetwork(input.network);
  const conflicts: string[] = [];

  const horizonNetwork = detectStellarNetworkFromUrl(input.horizonUrl);
  if (horizonNetwork !== 'unknown' && horizonNetwork !== expected) {
    conflicts.push(`Horizon URL belongs to "${horizonNetwork}"`);
  }

  const rpcNetwork = detectStellarNetworkFromUrl(input.sorobanRpcUrl);
  if (rpcNetwork !== 'unknown' && rpcNetwork !== expected) {
    conflicts.push(`Soroban RPC URL belongs to "${rpcNetwork}"`);
  }

  if (input.contractNetwork) {
    const contractNetwork = normalizeStellarCallNetwork(input.contractNetwork);
    if (contractNetwork !== expected) {
      conflicts.push(`contract metadata belongs to "${contractNetwork}"`);
    }
  }

  if (conflicts.length > 0) {
    const detail = `Stellar network mismatch: configured network is "${expected}" but ${conflicts.join(
      '; ',
    )}.`;
    throw new StellarCallError({
      code: 'STELLAR_NETWORK_MISMATCH',
      reason: 'network_mismatch',
      message: detail,
      diagnostic:
        'Check STELLAR_NETWORK, STELLAR_HORIZON_URL, STELLAR_SOROBAN_RPC_URL(S) and STELLAR_CONTRACT_NETWORK. All Stellar endpoints and contract metadata must use the same network; testnet is the safe default.',
      retryable: false,
      attempts: 0,
    });
  }

  return expected;
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

interface ErrorShape {
  name?: string;
  code?: string | number;
  message?: string;
  detail?: string;
  status?: number;
  statusCode?: number;
  response?: {
    status?: number;
    data?: {
      status?: number;
      detail?: string;
      message?: string;
      extras?: {
        result_codes?: {
          transaction?: string;
          operations?: string[];
        };
      };
    };
    headers?: Record<string, string | undefined>;
  };
}

const PERMANENT_TX_CODES = new Set([
  'tx_bad_auth',
  'tx_bad_seq',
  'tx_bad_auth_extra',
  'tx_malformed',
  'tx_not_supported',
  'tx_too_late',
  'tx_too_early',
  'tx_insufficient_balance',
  'tx_insufficient_fee',
  'tx_no_source_account',
  'tx_bad_sponsorship',
  'tx_bad_minseq_age_or_gap',
]);

function asErrorShape(error: unknown): ErrorShape {
  if (error && typeof error === 'object') {
    return error as ErrorShape;
  }
  return {};
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  const shape = asErrorShape(error);
  if (typeof shape.message === 'string') {
    return shape.message;
  }
  if (typeof shape.detail === 'string') {
    return shape.detail;
  }
  const data = shape.response?.data;
  if (typeof data?.detail === 'string') {
    return data.detail;
  }
  if (typeof data?.message === 'string') {
    return data.message;
  }
  return String(error ?? '');
}

function extractStatusCode(error: unknown): number | undefined {
  const shape = asErrorShape(error);
  const candidates = [
    shape.status,
    shape.statusCode,
    shape.response?.status,
    shape.response?.data?.status,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function extractRetryAfterMs(error: unknown): number | undefined {
  const headers = asErrorShape(error).response?.headers;
  if (!headers) {
    return undefined;
  }
  const raw =
    headers['retry-after'] ??
    headers['Retry-After'] ??
    headers['RETRY-AFTER'];
  if (!raw) {
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  return undefined;
}

function isDeliberateStopError(error: unknown): string | undefined {
  const shape = asErrorShape(error);
  const code = typeof shape.code === 'string' ? shape.code.toUpperCase() : '';
  if (code === 'STELLAR_CALL_TIMEOUT') {
    return 'timeout';
  }
  if (code === 'STELLAR_CALL_CANCELLED') {
    return 'cancelled';
  }
  return undefined;
}

/**
 * Classify an error from a Horizon/Soroban call. Unknown errors are treated as
 * permanent so the caller does not blindly retry an ambiguous operation.
 */
export function classifyStellarFailure(
  error: unknown,
): StellarFailureClassification {
  const shape = asErrorShape(error);
  const stopReason = isDeliberateStopError(error);
  if (stopReason === 'cancelled') {
    return {
      category: 'cancelled',
      reason: 'cancelled',
      retryable: false,
    };
  }
  if (stopReason === 'timeout') {
    return {
      category: 'transient',
      reason: 'timeout',
      retryable: true,
    };
  }

  const message = extractErrorMessage(error);
  const normalized = message.toLowerCase();
  const statusCode = extractStatusCode(error);
  const retryAfterMs = extractRetryAfterMs(error);
  const code =
    typeof shape.code === 'string' ? shape.code.toUpperCase() : '';

  if (
    code === 'STELLAR_NETWORK_MISMATCH' ||
    code === 'TX_BAD_NETWORK' ||
    /network mismatch|wrong network|different network|network isolation|passphrase.*(mismatch|does not match)/.test(
      normalized,
    )
  ) {
    return {
      category: 'network_mismatch',
      reason: 'network_mismatch',
      retryable: false,
      statusCode,
    };
  }

  if (
    shape.name === 'AbortError' &&
    /cancel|abort(ed)? by (caller|user)|request cancelled/.test(normalized)
  ) {
    return {
      category: 'cancelled',
      reason: 'cancelled',
      retryable: false,
    };
  }

  if (
    code === 'CONTRACT_PAUSED' ||
    /contract[_\s-]*paused|contract is paused/.test(normalized)
  ) {
    return {
      category: 'permanent',
      reason: 'contract_rejected',
      retryable: false,
      statusCode: statusCode ?? 503,
    };
  }

  const resultCodes = shape.response?.data?.extras?.result_codes;
  const txCode = resultCodes?.transaction?.toLowerCase();
  const operationCodes = resultCodes?.operations ?? [];
  if (
    (txCode && PERMANENT_TX_CODES.has(txCode)) ||
    (txCode && /^tx_/.test(txCode)) ||
    operationCodes.length > 0 ||
    /tx_bad_auth|tx_bad_seq|tx_malformed|tx_not_supported|tx_too_late|op_/.test(
      normalized,
    )
  ) {
    return {
      category: 'permanent',
      reason: 'contract_rejected',
      retryable: false,
      statusCode,
    };
  }

  if (statusCode === 429) {
    return {
      category: 'transient',
      reason: 'http_429',
      retryable: true,
      statusCode,
      retryAfterMs,
    };
  }
  if (statusCode === 408) {
    return {
      category: 'transient',
      reason: 'timeout',
      retryable: true,
      statusCode,
    };
  }
  if (statusCode === 425) {
    return {
      category: 'transient',
      reason: 'service_unavailable',
      retryable: true,
      statusCode,
    };
  }
  if (statusCode !== undefined && statusCode >= 500) {
    return {
      category: 'transient',
      reason: 'http_5xx',
      retryable: true,
      statusCode,
    };
  }
  if (statusCode !== undefined && statusCode >= 400) {
    return {
      category: 'permanent',
      reason: 'http_4xx',
      retryable: false,
      statusCode,
    };
  }

  if (/timeout|timed out|etimedout|deadline exceeded/.test(normalized)) {
    return {
      category: 'transient',
      reason: 'timeout',
      retryable: true,
      statusCode,
    };
  }
  if (/econnrefused|connection refused/.test(normalized)) {
    return {
      category: 'transient',
      reason: 'connection_refused',
      retryable: true,
      statusCode,
    };
  }
  if (/econnreset|connection reset|socket hang up|econnaborted/.test(normalized)) {
    return {
      category: 'transient',
      reason: 'network_reset',
      retryable: true,
      statusCode,
    };
  }
  if (/enotfound|eai_again|getaddrinfo|dns/.test(normalized)) {
    return {
      category: 'transient',
      reason: 'dns',
      retryable: true,
      statusCode,
    };
  }
  if (
    /fetch failed|network error|network request failed|network unavailable|enetunreach|ehostunreach/.test(
      normalized,
    )
  ) {
    return {
      category: 'transient',
      reason: 'network_unreachable',
      retryable: true,
      statusCode,
    };
  }
  if (
    /try_again_later|try again later|temporarily unavailable|service unavailable|overloaded|too many requests|rate limit/.test(
      normalized,
    )
  ) {
    return {
      category: 'transient',
      reason: 'service_unavailable',
      retryable: true,
      statusCode: statusCode ?? 503,
    };
  }

  if (
    /unauthorized|forbidden|invalid|malformed|bad auth|bad_auth|bad seq|bad_seq|non-retryable|not found/.test(
      normalized,
    )
  ) {
    return {
      category: 'permanent',
      reason: /bad auth|bad_auth|malformed|bad seq|bad_seq/.test(normalized)
        ? 'contract_rejected'
        : 'http_4xx',
      retryable: false,
      statusCode,
    };
  }

  return {
    category: 'permanent',
    reason: 'unknown',
    retryable: false,
    statusCode,
  };
}

// ---------------------------------------------------------------------------
// Bounded timeout + retry execution
// ---------------------------------------------------------------------------

class StellarCallStopSignalError extends Error {
  constructor(
    readonly code: 'STELLAR_CALL_TIMEOUT' | 'STELLAR_CALL_CANCELLED',
    message: string,
  ) {
    super(message);
    this.name = 'StellarCallStopSignalError';
  }
}

export interface StellarCallOperationContext {
  attempt: number;
  signal: AbortSignal;
}

export interface ExecuteStellarCallOptions {
  kind: 'read' | 'submit';
  operation: StellarCallOperation;
  /** Override the metric network label (normalized to a bounded value). */
  network?: string;
  metrics?: StellarCallMetrics;
  /**
   * Explicitly allow retrying a submit call. Use only when the caller has an
   * idempotency key or reconciles the transaction hash before retrying.
   * Defaults to policy.submitRetryEnabled (false).
   */
  retrySubmit?: boolean;
  signal?: AbortSignal;
  /** Injectable for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run one attempt with a bounded timeout. Aborts the provided signal on
 * timeout or caller cancellation, and rejects even if the operation ignores
 * its AbortSignal.
 */
export async function withStellarTimeout<T>(
  operation: (context: StellarCallOperationContext) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  attempt = 1,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw new StellarCallStopSignalError(
      'STELLAR_CALL_CANCELLED',
      'Stellar call was cancelled by the caller',
    );
  }

  const controller = new AbortController();
  const durationMs = Math.max(
    STELLAR_CALL_POLICY_LIMITS.timeoutMs.min,
    Math.floor(timeoutMs),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancelled = false;
  let rejectCancellation: ((error: Error) => void) | undefined;

  const onExternalAbort = () => {
    cancelled = true;
    controller.abort();
    rejectCancellation?.(
      new StellarCallStopSignalError(
        'STELLAR_CALL_CANCELLED',
        'Stellar call was cancelled by the caller',
      ),
    );
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(
        new StellarCallStopSignalError(
          'STELLAR_CALL_TIMEOUT',
          `Stellar call timed out after ${durationMs}ms`,
        ),
      );
    }, durationMs);
  });

  const cancellationPromise = new Promise<never>((_, reject) => {
    rejectCancellation = reject;
  });

  try {
    return await Promise.race([
      operation({ attempt, signal: controller.signal }),
      timeoutPromise,
      cancellationPromise,
    ]);
  } catch (error) {
    if (timedOut) {
      throw new StellarCallStopSignalError(
        'STELLAR_CALL_TIMEOUT',
        `Stellar call timed out after ${durationMs}ms`,
      );
    }
    if (cancelled || externalSignal?.aborted) {
      throw new StellarCallStopSignalError(
        'STELLAR_CALL_CANCELLED',
        'Stellar call was cancelled by the caller',
      );
    }
    throw error;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function diagnosticForFailure(
  classification: StellarFailureClassification,
  attempts: number,
  timeoutMs: number,
): string {
  switch (classification.reason) {
    case 'timeout':
      return `Stellar call timed out after ${timeoutMs}ms per attempt (${attempts} attempt(s)). Check the Horizon/Soroban endpoint, network connectivity and timeouts, then retry.`;
    case 'http_429':
      return `Stellar endpoint rate-limited the request after ${attempts} attempt(s). Wait for the retry window and retry.`;
    case 'http_5xx':
      return `Stellar endpoint is unavailable (HTTP ${classification.statusCode ?? '5xx'}) after ${attempts} attempt(s). Check endpoint health and retry later.`;
    case 'service_unavailable':
      return `Stellar service is temporarily unavailable after ${attempts} attempt(s). Check endpoint health and retry later.`;
    case 'network_reset':
    case 'connection_refused':
    case 'dns':
    case 'network_unreachable':
      return `Stellar endpoint is unreachable (${classification.reason}) after ${attempts} attempt(s). Verify DNS, firewall and the configured endpoint URL.`;
    case 'http_4xx':
      return `Stellar endpoint rejected the request with HTTP ${classification.statusCode ?? '4xx'}. Verify the transaction parameters and configured network before retrying.`;
    case 'contract_rejected':
      return 'Soroban rejected the contract operation. Check transaction result codes, authorization and contract pause state; do not retry the same transaction automatically.';
    case 'network_mismatch':
      return 'Stellar network mismatch between configuration and endpoint. Align STELLAR_NETWORK, endpoint URLs and contract metadata; testnet is the safe default.';
    case 'cancelled':
      return 'Stellar call was cancelled by the caller.';
    default:
      return `Stellar call failed with an unclassified error after ${attempts} attempt(s). Inspect backend diagnostics without logging secrets before retrying.`;
  }
}

function outcomeForCategory(
  category: StellarCallFailureCategory,
): StellarCallOutcome {
  switch (category) {
    case 'transient':
      return 'transient_failure';
    case 'permanent':
      return 'permanent_failure';
    case 'network_mismatch':
      return 'network_mismatch';
    case 'cancelled':
      return 'cancelled';
  }
}

function errorCodeForFailure(
  classification: StellarFailureClassification,
): StellarCallErrorCode {
  switch (classification.category) {
    case 'network_mismatch':
      return 'STELLAR_NETWORK_MISMATCH';
    case 'cancelled':
      return 'STELLAR_CANCELLED';
    case 'permanent':
      return 'STELLAR_PERMANENT_FAILURE';
    case 'transient':
      return classification.reason === 'timeout'
        ? 'STELLAR_TIMEOUT'
        : 'STELLAR_TRANSIENT_FAILURE';
  }
}

/**
 * Execute a Stellar network call with a bounded timeout, bounded exponential
 * backoff and safe retry rules.
 *
 * - Reads retry only on transient failures.
 * - Submits do not retry automatically unless retrySubmit is true or
 *   policy.submitRetryEnabled is true (caller has idempotency/reconciliation).
 * - Permanent failures, network mismatches and cancellations never retry.
 */
export async function executeStellarCall<T>(
  policy: StellarCallPolicy | Partial<StellarCallPolicy>,
  options: ExecuteStellarCallOptions,
  operation: (context: StellarCallOperationContext) => Promise<T>,
): Promise<T> {
  const resolved = resolveStellarCallPolicy(policy);
  const metricNetwork = normalizeMetricNetwork(
    options.network ?? resolved.network,
  );
  const metricOperation = normalizeOperation(options.operation);
  const sleep = options.sleep ?? defaultSleep;
  const allowSubmitRetry =
    options.retrySubmit ?? resolved.submitRetryEnabled;

  let lastClassification: StellarFailureClassification = {
    category: 'permanent',
    reason: 'unknown',
    retryable: false,
  };
  let lastError: unknown;

  for (let attempt = 1; attempt <= resolved.maxAttempts; attempt += 1) {
    try {
      const result = await withStellarTimeout(
        operation,
        resolved.timeoutMs,
        options.signal,
        attempt,
      );
      options.metrics?.record({
        network: metricNetwork,
        operation: metricOperation,
        outcome: 'success',
        reason: 'none',
        attempt: toAttemptBucket(attempt),
      });
      return result;
    } catch (error) {
      if (options.signal?.aborted) {
        const cancelled: StellarFailureClassification = {
          category: 'cancelled',
          reason: 'cancelled',
          retryable: false,
        };
        options.metrics?.record({
          network: metricNetwork,
          operation: metricOperation,
          outcome: 'cancelled',
          reason: 'cancelled',
          attempt: toAttemptBucket(attempt),
        });
        throw new StellarCallError({
          code: 'STELLAR_CANCELLED',
          reason: 'cancelled',
          message: 'Stellar call was cancelled by the caller',
          diagnostic: diagnosticForFailure(cancelled, attempt, resolved.timeoutMs),
          retryable: false,
          attempts: attempt,
        });
      }

      const classification = classifyStellarFailure(error);
      lastClassification = classification;
      lastError = error;

      const canRetryCategory = classification.category === 'transient';
      const canRetryKind =
        options.kind !== 'submit' || allowSubmitRetry;
      const canRetryAttempt = attempt < resolved.maxAttempts;

      if (canRetryCategory && canRetryKind && canRetryAttempt) {
        const delay = Math.min(
          resolved.maxDelayMs,
          resolved.baseDelayMs * 2 ** (attempt - 1),
        );
        options.metrics?.record({
          network: metricNetwork,
          operation: metricOperation,
          outcome: 'retry',
          reason: classification.reason,
          attempt: toAttemptBucket(attempt),
        });
        if (delay > 0) {
          await sleep(delay);
        }
        continue;
      }

      options.metrics?.record({
        network: metricNetwork,
        operation: metricOperation,
        outcome: outcomeForCategory(classification.category),
        reason: classification.reason,
        attempt: toAttemptBucket(attempt),
      });

      const rawMessage = extractErrorMessage(lastError);
      const baseMessage =
        options.kind === 'submit' &&
        classification.category === 'transient' &&
        !allowSubmitRetry
          ? `${rawMessage} (submit not retried automatically to avoid duplicate submission)`
          : rawMessage;
      const message = baseMessage || 'Stellar call failed';

      throw new StellarCallError({
        code: errorCodeForFailure(classification),
        reason: classification.reason,
        message,
        diagnostic: diagnosticForFailure(
          classification,
          attempt,
          resolved.timeoutMs,
        ),
        retryable: classification.retryable,
        attempts: attempt,
        statusCode: classification.statusCode,
        retryAfterMs: classification.retryAfterMs,
      });
    }
  }

  throw new StellarCallError({
    code: errorCodeForFailure(lastClassification),
    reason: lastClassification.reason,
    message: extractErrorMessage(lastError) || 'Stellar call failed',
    diagnostic: diagnosticForFailure(
      lastClassification,
      resolved.maxAttempts,
      resolved.timeoutMs,
    ),
    retryable: lastClassification.retryable,
    attempts: resolved.maxAttempts,
    statusCode: lastClassification.statusCode,
    retryAfterMs: lastClassification.retryAfterMs,
  });
}

// ---------------------------------------------------------------------------
// Bounded label normalization and message sanitization
// ---------------------------------------------------------------------------

export function normalizeMetricNetwork(
  value: string | undefined,
): StellarCallMetricNetwork {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'mainnet' || normalized === 'public') {
    return 'mainnet';
  }
  if (normalized === 'futurenet') {
    return 'futurenet';
  }
  if (normalized === 'testnet') {
    return 'testnet';
  }
  return 'unknown';
}

export function normalizeOperation(
  value: string | undefined,
): StellarCallOperation {
  const normalized = (value ?? '').trim().toLowerCase();
  return (STELLAR_CALL_OPERATIONS as readonly string[]).includes(normalized)
    ? (normalized as StellarCallOperation)
    : 'other';
}

export function normalizeOutcome(
  value: string | undefined,
): StellarCallOutcome {
  const normalized = (value ?? '').trim().toLowerCase();
  return (STELLAR_CALL_OUTCOMES as readonly string[]).includes(normalized)
    ? (normalized as StellarCallOutcome)
    : 'permanent_failure';
}

export function normalizeReason(
  value: string | undefined,
): StellarFailureReason {
  const normalized = (value ?? '').trim().toLowerCase();
  return (STELLAR_FAILURE_REASONS as readonly string[]).includes(normalized)
    ? (normalized as StellarFailureReason)
    : 'unknown';
}

export function normalizeAttemptBucket(
  value: string | number | undefined,
): StellarAttemptBucket {
  if (value === '1' || value === 1) return '1';
  if (value === '2' || value === 2) return '2';
  if (value === '3+' || (typeof value === 'number' && value >= 3)) return '3+';
  return '1';
}

function toAttemptBucket(attempt: number): StellarAttemptBucket {
  return attempt <= 1 ? '1' : attempt === 2 ? '2' : '3+';
}

/**
 * Redact secrets and signing material from failure text before it reaches an
 * error message, diagnostic, log or metric sink.
 */
export function sanitizeFailureMessage(message: string): string {
  const redacted = redactSecretStrings(String(message ?? ''));
  return redacted
    .replace(
      /\b(pin|password|passphrase|secret(?:[_-]?key)?|seed(?:[_-]?phrase)?|signing[_-]?key)\b\s*[:=]\s*["']?[^\s"',;]+["']?/gi,
      '$1=[REDACTED]',
    )
    .slice(0, 500);
}
