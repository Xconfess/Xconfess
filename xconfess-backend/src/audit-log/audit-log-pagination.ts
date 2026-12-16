// src/audit-log/audit-log-pagination.ts
/**
 * Issue #2555: bounded, stable pagination for the admin audit log.
 *
 * - `limit` is clamped to [1, MAX_AUDIT_LOG_PAGE_SIZE] (default 100), so a
 *   single request can never scan an unbounded number of rows.
 * - Keyset ("cursor") pagination is available for the default ordering
 *   (newest first). The cursor is an opaque, URL-safe token encoding the
 *   last row's `createdAt` (millisecond precision) and `id`; rows are ordered
 *   by (createdAt truncated to ms DESC, id DESC) so pages never overlap or
 *   skip rows, even when many entries share a timestamp or new entries are
 *   written while paging.
 * - Offset pagination keeps working unchanged for existing clients.
 */

export const DEFAULT_AUDIT_LOG_PAGE_SIZE = 100;
export const MAX_AUDIT_LOG_PAGE_SIZE = 500;
/** Cursor tokens are tiny; anything bigger is rejected before decoding. */
const MAX_CURSOR_LENGTH = 256;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuditLogCursor {
  createdAt: Date;
  id: string;
}

export class InvalidAuditLogCursorError extends Error {
  constructor() {
    super('Invalid audit log cursor');
    this.name = 'InvalidAuditLogCursorError';
  }
}

export function clampAuditLogLimit(raw: unknown): number {
  const parsed =
    typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_AUDIT_LOG_PAGE_SIZE;
  return Math.min(MAX_AUDIT_LOG_PAGE_SIZE, Math.max(1, Math.trunc(parsed)));
}

export function normalizeAuditLogOffset(raw: unknown): number {
  const parsed =
    typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.trunc(parsed);
}

export function encodeAuditLogCursor(cursor: AuditLogCursor): string {
  return Buffer.from(
    JSON.stringify({ t: cursor.createdAt.toISOString(), id: cursor.id }),
    'utf8',
  ).toString('base64url');
}

export function decodeAuditLogCursor(token: string): AuditLogCursor {
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > MAX_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(token)
  ) {
    throw new InvalidAuditLogCursorError();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidAuditLogCursorError();
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new InvalidAuditLogCursorError();
  }
  const { t, id } = parsed as { t?: unknown; id?: unknown };
  if (
    typeof t !== 'string' ||
    typeof id !== 'string' ||
    !UUID_PATTERN.test(id)
  ) {
    throw new InvalidAuditLogCursorError();
  }
  const createdAt = new Date(t);
  if (!Number.isFinite(createdAt.getTime())) {
    throw new InvalidAuditLogCursorError();
  }
  return { createdAt, id };
}
