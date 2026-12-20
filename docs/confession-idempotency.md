# Confession creation idempotency

Issue #2136 is enforced by `ConfessionIdempotencyService` in
`xconfess-backend/src/confession/`.

## Scope

An idempotency key is scoped to the session and the operation:

- **Session**: the key is derived with `computeScopedIdempotencyKey` from the
  anonymous session/user context, so two different sessions cannot share a key.
- **Operation**: the key only applies to confession creation. Other write
  operations use their own key namespaces.

The client supplies the key in the `Idempotency-Key` header on
`POST /confessions`.

## Behaviour

The service canonicalizes the request payload and hashes it (SHA-256), then
atomically inserts a `processing` row guarded by a unique key:

| Existing row | Outcome |
| --- | --- |
| none | First request proceeds; caller commits `completed` on success or `failed` on error. |
| `completed`, same payload hash | Cached confession returned; no second insert and no moderation events. |
| `completed`, different payload hash | `409 Conflict` — the key may not be reused with a different payload. |
| `processing` | Caller waits (up to 5s) for the first request to commit, then replays its result. |
| `failed` | Retry is allowed with the same key. |

Payload canonicalization ignores non-semantic differences (for example, tag
order and null vs undefined) so equivalent retries replay correctly.

## Verification

- `confession.service.idempotency.spec.ts` covers first calls, replays,
  conflicting payload reuse, concurrent duplicates and failure commits.
- `confession-idempotency.pg.spec.ts` covers the PostgreSQL unique-constraint
  race under concurrent retries.
