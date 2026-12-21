// src/moderation/moderation-webhook-replay-policy.ts
/**
 * Timestamp / replay-window policy for the HMAC-signed moderation webhook
 * (issue #2557). Kept as pure functions so the boundaries are deterministic
 * and testable without wall-clock time.
 *
 * Configuration (all optional, all clamped to safe bounds):
 *
 * | Variable                              | Default | Bounds        |
 * |---------------------------------------|---------|---------------|
 * | WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS   | 300     | 30 .. 900     |
 * | WEBHOOK_MAX_CLOCK_SKEW_SECONDS        | 60      | 0 .. tolerance|
 * | WEBHOOK_EVENT_RETENTION_HOURS         | 72      | 1 .. 2160     |
 *
 * Rules:
 *  - A signature timestamp is Unix seconds, digits only.
 *  - Accepted iff  -tolerance <= (signedAt - now) <= maxClockSkew.
 *    Both edges are inclusive; one second past either edge is rejected.
 *  - Processed event IDs are retained for at least
 *    max(retention, 2 x tolerance) so an ID is always remembered for longer
 *    than any signature carrying it can stay fresh (signedAt can be at most
 *    `maxClockSkew <= tolerance` ahead of now, then fresh for `tolerance`).
 *
 * Nothing in this module sees the secret, the signature or the payload; its
 * rejection details only contain the timestamp offset in whole seconds.
 */

export const MIN_TOLERANCE_SECONDS = 30;
export const MAX_TOLERANCE_SECONDS = 900;
export const DEFAULT_TOLERANCE_SECONDS = 300;
export const DEFAULT_MAX_CLOCK_SKEW_SECONDS = 60;
export const DEFAULT_EVENT_RETENTION_HOURS = 72;
export const MIN_EVENT_RETENTION_HOURS = 1;
export const MAX_EVENT_RETENTION_HOURS = 24 * 90;

/** Unix seconds, digits only (rejects "1e9", " 12", "12.5", ...). */
const UNIX_SECONDS_PATTERN = /^\d{1,12}$/;

export interface WebhookReplayPolicy {
  toleranceSeconds: number;
  maxClockSkewSeconds: number;
  eventRetentionMs: number;
}

export type WebhookTimestampRejection =
  | 'invalid_timestamp'
  | 'future_timestamp'
  | 'stale_timestamp';

export type WebhookTimestampVerdict =
  | { ok: true; signedAtSeconds: number; offsetSeconds: number }
  | {
      ok: false;
      reason: WebhookTimestampRejection;
      /** signedAt - now in whole seconds (absent for invalid timestamps). */
      offsetSeconds?: number;
    };

export function clampNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = Number(raw);
  if (
    raw === undefined ||
    raw === null ||
    raw === '' ||
    typeof raw === 'boolean' ||
    !Number.isFinite(value)
  ) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

/** Builds the bounded policy from configuration lookups. */
export function resolveWebhookReplayPolicy(
  get: (key: string) => unknown,
): WebhookReplayPolicy {
  // Bounded so a misconfiguration cannot open an unbounded replay window.
  const toleranceSeconds = clampNumber(
    get('WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS'),
    DEFAULT_TOLERANCE_SECONDS,
    MIN_TOLERANCE_SECONDS,
    MAX_TOLERANCE_SECONDS,
  );
  const maxClockSkewSeconds = Math.min(
    toleranceSeconds,
    clampNumber(
      get('WEBHOOK_MAX_CLOCK_SKEW_SECONDS'),
      DEFAULT_MAX_CLOCK_SKEW_SECONDS,
      0,
      MAX_TOLERANCE_SECONDS,
    ),
  );
  // Event IDs must outlive the window in which a signature is still fresh,
  // otherwise a captured delivery could be replayed after its row expired.
  const retentionHours = clampNumber(
    get('WEBHOOK_EVENT_RETENTION_HOURS'),
    DEFAULT_EVENT_RETENTION_HOURS,
    MIN_EVENT_RETENTION_HOURS,
    MAX_EVENT_RETENTION_HOURS,
  );
  const eventRetentionMs = Math.max(
    retentionHours * 3600 * 1000,
    toleranceSeconds * 2 * 1000,
  );

  return { toleranceSeconds, maxClockSkewSeconds, eventRetentionMs };
}

/**
 * Decides whether a signature timestamp is inside the accepted window.
 * `nowMs` is injected so tests are deterministic.
 */
export function evaluateWebhookTimestamp(
  rawTimestamp: string,
  nowMs: number,
  policy: Pick<WebhookReplayPolicy, 'toleranceSeconds' | 'maxClockSkewSeconds'>,
): WebhookTimestampVerdict {
  const signedAtSeconds =
    typeof rawTimestamp === 'string' && UNIX_SECONDS_PATTERN.test(rawTimestamp)
      ? Number(rawTimestamp)
      : NaN;
  if (!Number.isFinite(signedAtSeconds) || signedAtSeconds <= 0) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  const offsetSeconds = (signedAtSeconds * 1000 - nowMs) / 1000;
  if (offsetSeconds > policy.maxClockSkewSeconds) {
    return {
      ok: false,
      reason: 'future_timestamp',
      offsetSeconds: Math.round(offsetSeconds),
    };
  }
  if (-offsetSeconds > policy.toleranceSeconds) {
    return {
      ok: false,
      reason: 'stale_timestamp',
      offsetSeconds: Math.round(offsetSeconds),
    };
  }
  return { ok: true, signedAtSeconds, offsetSeconds };
}
