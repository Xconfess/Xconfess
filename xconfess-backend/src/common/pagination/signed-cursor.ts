import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/** A cursor is valid for this long after it is issued. */
export const CURSOR_TTL_MS = 24 * 60 * 60 * 1000;

/** Cursors longer than this are refused before any decoding work (#2553). */
export const MAX_CURSOR_LENGTH = 1024;

let processSecret: Buffer | undefined;

/**
 * Key for signing cursors. Set `CURSOR_SECRET` in production so cursors stay valid across
 * restarts and replicas. Without it, a random per-process key is used: cursors then stop
 * working after a restart, which is safe because they are short-lived anyway.
 */
function signingKey(): Buffer {
  const configured = process.env.CURSOR_SECRET;
  if (configured && configured.length >= 32) return Buffer.from(configured, 'utf8');
  processSecret ??= randomBytes(32);
  return processSecret;
}

const b64url = (buf: Buffer) => buf.toString('base64url');
const sign = (body: string) => b64url(createHmac('sha256', signingKey()).update(body).digest());
const contextHash = (context: string) => createHash('sha256').update(context).digest('hex');

interface Envelope<T> {
  /** The paging position. */
  p: T;
  /** Hash of the filter context the cursor was issued for. */
  c: string;
  /** Expiry, in epoch milliseconds. */
  e: number;
}

/**
 * Issue a cursor for `payload`, bound to `context` (the sort and filters of the feed). A
 * cursor only resumes the feed it was issued for, and only until it expires.
 */
export function encodeSignedCursor<T>(payload: T, context: string, now: number = Date.now()): string {
  const envelope: Envelope<T> = { p: payload, c: contextHash(context), e: now + CURSOR_TTL_MS };
  const body = b64url(Buffer.from(JSON.stringify(envelope), 'utf8'));
  return `${body}.${sign(body)}`;
}

/**
 * Read a cursor. Returns undefined, never throws, for anything that is not a cursor this server
 * issued for `context`: a bad signature, a changed body, another feed's cursor, an expired
 * cursor, or a malformed or oversized value. Callers then treat the request as having no cursor.
 */
export function decodeSignedCursor<T>(cursor: string | undefined, context: string, now: number = Date.now()): T | undefined {
  if (!cursor || cursor.length > MAX_CURSOR_LENGTH) return undefined;
  const dot = cursor.indexOf('.');
  if (dot <= 0 || dot === cursor.length - 1) return undefined;
  const body = cursor.slice(0, dot);
  const given = Buffer.from(cursor.slice(dot + 1), 'base64url');
  const expected = Buffer.from(sign(body), 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;

  let envelope: Envelope<T>;
  try {
    envelope = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Envelope<T>;
  } catch {
    return undefined;
  }
  if (!envelope || typeof envelope !== 'object') return undefined;
  if (envelope.c !== contextHash(context)) return undefined;
  if (typeof envelope.e !== 'number' || envelope.e <= now) return undefined;
  return envelope.p;
}
