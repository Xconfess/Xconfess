# Moderation webhook: timestamp, clock skew and replay window (#2557)

`POST /webhooks/moderation/results` is authenticated with
`X-Webhook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`. The HMAC is
computed over `<t>.<JSON body>`, which binds the timestamp to the body. The
policy lives in `src/moderation/moderation-webhook-replay-policy.ts`.

## Configuration (bounded)

| Variable                              | Default | Bounds                          |
|---------------------------------------|---------|---------------------------------|
| `WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS` | 300     | 30 .. 900                       |
| `WEBHOOK_MAX_CLOCK_SKEW_SECONDS`      | 60      | 0 .. tolerance                  |
| `WEBHOOK_EVENT_RETENTION_HOURS`       | 72      | 1 .. 2160, never below 2 x tolerance |

Out-of-range values are clamped and invalid values fall back to the default,
so a misconfiguration cannot open an unbounded replay window.

## Timestamp rules

With `offset = t - now`:

| Condition                         | Result                           | Audit reason        |
|-----------------------------------|----------------------------------|---------------------|
| `t` not 1-12 digits, or `0`       | `400`                            | `invalid_timestamp` |
| `offset > maxClockSkew`           | `401` "timestamp is in the future" | `future_timestamp`  |
| `-offset > tolerance`             | `401` "Stale webhook delivery"   | `stale_timestamp`   |
| otherwise                         | continue to signature check      | none                |

Both edges are inclusive: exactly `-tolerance` and exactly `+maxClockSkew` are
accepted, and one second beyond either is rejected.

Stale and future deliveries are rejected **before** the signature is verified.
Their unverified payload is never written to the moderation log. Only a
redacted audit entry is recorded: reason, confession id, event id and the
offset in seconds.

## Replay identifiers

- `eventId` is required: 1-128 characters of `[A-Za-z0-9._:-]`.
- An event id is claimed in the same transaction that applies the result.
  The same id with the same payload is acknowledged as idempotent and not
  re-applied, even when re-signed with a fresh timestamp. The same id with a
  different payload returns `409`.
- Event ids are retained for at least `max(retention, 2 x tolerance)`. That is
  longer than any signature can stay fresh, so a captured delivery can never
  be replayed after its id expires.

Audit entries and logs never contain the signature, the secret or the payload
body.
