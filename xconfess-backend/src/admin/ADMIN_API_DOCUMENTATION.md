# Admin API Documentation

## Overview
The Admin API provides endpoints for moderators to manage reports, confessions, users, and view platform analytics. All endpoints require admin authentication.

## Authentication
All admin endpoints require:
- Valid JWT token in `Authorization: Bearer <token>` header
- User must have `isAdmin: true` in their user record

## Endpoints

### Reports

#### GET /api/admin/reports
List all reports with filtering options.

**Query Parameters:**
- `status` (optional): Filter by status (`pending`, `reviewing`, `resolved`, `dismissed`)
- `type` (optional): Filter by type (`spam`, `harassment`, `hate_speech`, `inappropriate_content`, `copyright`, `other`)
- `startDate` (optional): Filter reports created after this date (ISO string)
- `endDate` (optional): Filter reports created before this date (ISO string)
- `limit` (optional, default: 20, max: 100): Number of results per page. Values above 100 are capped at 100; values that are not positive integers use the default.
- `cursor` (optional): The `nextCursor` value from the previous page. Omit it for the first page.

**Response:**
```json
{
  "data": [...],
  "nextCursor": "eyJpZCI6Ii4uLiIsImNyZWF0ZWRBdCI6Ii4uLiIsInRzIjoiLi4uIn0=",
  "hasMore": true,
  "hasNextPage": true,
  "limit": 20
}
```

**Ordering and cursor semantics (consistency while reports change status):**

- Reports come newest first, ordered by `createdAt DESC, id DESC`. Neither key changes after a report is created, and `id` is unique, so the order is total and resolving, dismissing or re-prioritizing a report never moves it.
- The cursor is opaque. It records the position of the last report on the page: its `id` and its exact stored timestamp, at full microsecond precision. The next page starts strictly after that position, so one walk through the queue never returns a report twice. This holds even if the report the cursor points at has been resolved, dismissed or deleted.
- Without a `status` filter, every report that exists for the whole walk is returned exactly once, whatever status changes happen between page requests.
- With a `status` filter (for example `status=pending`), a report that leaves the filter before its page is read (because it was resolved or dismissed) is not returned. A report that matches the filter for the whole walk is returned exactly once. Already-read pages are never shifted, so no other report is skipped because of it. This is the difference from offset pagination, where every report resolved on an earlier page pushes a different, unread report off the next one.
- Reports created after the walk began sort before the cursor. They appear on the next walk from the first page, not partway through this one.
- A malformed cursor gets `400 Bad Request` (`cursor must be a valid opaque pagination token.`) instead of silently restarting from the first page. Cursors issued before exact timestamps were added are still accepted.
- These guarantees are covered by `src/admin/services/admin-report-pagination.pg.spec.ts`, which changes report statuses between page requests against PostgreSQL.

#### GET /api/admin/reports/:id
Get a specific report by ID.

**Response:**
```json
{
  "id": "uuid",
  "confessionId": "uuid",
  "type": "spam",
  "status": "pending",
  "reason": "...",
  "createdAt": "2024-01-01T00:00:00Z",
  ...
}
```

#### PATCH /api/admin/reports/:id/resolve
Resolve a report.

**Body:**
```json
{
  "resolutionNotes": "Optional notes about the resolution"
}
```

#### PATCH /api/admin/reports/:id/dismiss
Dismiss a report.

**Body:**
```json
{
  "resolutionNotes": "Optional notes about why it was dismissed"
}
```

#### PATCH /api/admin/reports/bulk-resolve
Resolve multiple reports at once.

**Body:**
```json
{
  "reportIds": ["uuid1", "uuid2", ...],
  "notes": "Optional notes"
}
```

### Confessions

#### DELETE /api/admin/confessions/:id
Delete a confession (soft delete).

**Body:**
```json
{
  "reason": "Optional reason for deletion"
}
```

#### PATCH /api/admin/confessions/:id/hide
Hide a confession from public view.

**Body:**
```json
{
  "reason": "Optional reason for hiding"
}
```

#### PATCH /api/admin/confessions/:id/unhide
Unhide a previously hidden confession.

### Users

#### GET /api/admin/users/search
Search for users by username.

**Query Parameters:**
- `q` (required): Search query
- `limit` (optional, default: 50): Number of results
- `offset` (optional, default: 0): Pagination offset

#### GET /api/admin/users/:id/history
Get user history including reports and confessions.

#### PATCH /api/admin/users/:id/ban
Ban a user.

**Body:**
```json
{
  "reason": "Optional reason for ban"
}
```

#### PATCH /api/admin/users/:id/unban
Unban a user.

### Analytics

#### GET /api/admin/analytics
Get platform analytics and statistics.

**Query Parameters:**
- `startDate` (optional): Start date for analytics period (ISO string)
- `endDate` (optional): End date for analytics period (ISO string)

**Response:**
```json
{
  "overview": {
    "totalUsers": 1000,
    "activeUsers": 500,
    "totalConfessions": 5000,
    "totalReports": 100,
    "bannedUsers": 10,
    "hiddenConfessions": 50,
    "deletedConfessions": 20
  },
  "reports": {
    "byStatus": [...],
    "byType": [...]
  },
  "trends": {
    "confessionsOverTime": [...]
  }
}
```

### Audit Logs

#### GET /api/admin/audit-logs
Get audit logs of all moderation actions.

**Query Parameters:**
- `adminId` (optional): Filter by admin user ID
- `action` (optional): Filter by action type
- `entityType` (optional): Filter by entity type (`report`, `confession`, `user`)
- `entityId` (optional): Filter by specific entity ID
- `limit` (optional, default: 100): Number of results
- `offset` (optional, default: 0): Pagination offset

## Error Responses

All endpoints may return:
- `401 Unauthorized`: Missing or invalid authentication token
- `403 Forbidden`: User is not an admin
- `404 Not Found`: Resource not found
- `400 Bad Request`: Invalid request parameters

## Rate Limiting
Admin endpoints are subject to the same rate limiting as other endpoints (configured via ThrottlerModule).
