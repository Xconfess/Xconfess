# Moderation transitions: stale-write protection (#2554)

`PATCH /admin/moderation/:id/transition` uses optimistic concurrency so two
moderators acting on the same item cannot silently overwrite each other.

## Request

Two optional preconditions are accepted next to `nextState`, `reason` and
`notes`:

| Field               | Type                 | Meaning                                                       |
|---------------------|----------------------|---------------------------------------------------------------|
| `expectedState`     | `ModerationStatus`   | The state the moderator acted on.                             |
| `expectedUpdatedAt` | ISO-8601 date-time   | The item's `updatedAt` as last read: the item's version token. |

Both are optional, so existing clients keep working. Clients should send them
on every transition. `expectedUpdatedAt` gives the strongest guarantee.

## Behaviour

1. The row is read with `SELECT ... FOR UPDATE`, so concurrent transitions on
   one item are serialized.
2. With the lock held, every precondition that was supplied is compared with
   the stored row. Any mismatch is a stale write.
3. A successful transition always moves `updatedAt` forward (strictly
   increasing, even inside one millisecond), so every write produces a new
   version token.

## Stale-write response

```http
HTTP/1.1 409 Conflict
{
  "status": 409,
  "statusCode": 409,
  "code": "CONFLICT",
  "message": "Moderation item was changed by another moderator; reload it and retry.",
  "details": {
    "reason": "stale_version",
    "currentState": "escalated",
    "currentUpdatedAt": "2026-01-02T00:00:00.000Z"
  }
}
```

Nothing is written and no audit entry is recorded for a rejected stale write.
The client should reload the item and, if the action still makes sense, retry
with the new `currentState` / `currentUpdatedAt`.

The response never includes the confession text or moderation-log content.

## Data contract

No schema migration is needed: the existing `moderation_logs.updatedAt`
column is the version token.
