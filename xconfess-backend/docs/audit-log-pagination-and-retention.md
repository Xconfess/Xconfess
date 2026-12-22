# Admin audit log: pagination, limits, access and retention (#2555)

## Access

`GET /admin/audit-logs` sits on `AdminController`, which is guarded at the
class level by `JwtAuthGuard` and `AdminGuard`. Unauthenticated callers and
any non-admin role get `403`. No method-level override loosens this.

## Pagination

| Query param | Notes                                                                        |
|-------------|------------------------------------------------------------------------------|
| `limit`     | Clamped to `1..500`. Default `100`. The effective value is echoed as `limit`. |
| `offset`    | Unchanged legacy offset paging. Negative or invalid values become `0`.       |
| `cursor`    | Opaque keyset cursor (`nextCursor` from a previous page). Only with `sortBy=createdAt` (either direction). `offset` is ignored when it is set. |

Response (additive: `nextCursor` is new):

```json
{ "logs": [], "total": 0, "limit": 100, "offset": 0, "nextCursor": null }
```

- Rows are ordered by `createdAt`, then by `id` as a unique tie-breaker, so
  page boundaries are stable even when many entries share a timestamp.
- Cursor pages compare `(createdAt, id)` at full database precision against
  the cursor row. Entries written while a client is paging never cause skipped
  or duplicated rows. If the cursor row has since been purged, the comparison
  falls back to the cursor's millisecond timestamp.
- `nextCursor` is `null` on the last page and for sorts other than `createdAt`.
- With a cursor, `total` counts the matching entries after the cursor.
- An invalid or tampered cursor, or a cursor with another `sortBy`, returns
  `400`.

The admin UI CSV export pages through the results 500 rows at a time instead
of asking for every row in one request.

## Retention and legal hold

`AuditLogRetentionService` runs daily at 03:00 (server time). It is **off
unless configured**, so deploying it changes nothing.

| Variable                          | Default | Meaning                                                        |
|-----------------------------------|---------|----------------------------------------------------------------|
| `AUDIT_LOG_RETENTION_DAYS`        | unset   | Unset/`0` = keep forever. Otherwise clamped to `30..3650` days. |
| `AUDIT_LOG_LEGAL_HOLD`            | `false` | `true` suspends every purge (global legal hold).               |
| `AUDIT_LOG_RETENTION_DRY_RUN`     | `false` | `true` only counts what would be purged.                       |
| `AUDIT_LOG_RETENTION_BATCH_SIZE`  | `500`   | Rows per delete, clamped to `1..5000`.                         |
| `AUDIT_LOG_RETENTION_MAX_BATCHES` | `20`    | Batches per run, clamped to `1..1000`. Any rest is purged next run. |

Per-entry legal hold: any audit entry whose `metadata.legalHold` is `true` is
never purged, whatever its age.

Purge logs contain only counts, the cutoff and error class names. They never
contain metadata values, notes or query text.
