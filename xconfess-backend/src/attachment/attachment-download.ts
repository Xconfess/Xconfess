import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

/** A download link is valid for this long; each use still re-checks ownership (#2551). */
export const DOWNLOAD_LINK_TTL_MS = 5 * 60 * 1000;

let processKey: Buffer | undefined;

/** `DOWNLOAD_LINK_SECRET` (32+ characters) in production; otherwise a random per-process key. */
function linkKey(): Buffer {
  const configured = process.env.DOWNLOAD_LINK_SECRET;
  if (configured && configured.length >= 32) return Buffer.from(configured, 'utf8');
  processKey ??= randomBytes(32);
  return processKey;
}

const b64url = (buf: Buffer) => buf.toString('base64url');
const sign = (body: string) => b64url(createHmac('sha256', linkKey()).update(body).digest());

interface LinkPayload {
  /** Attachment id. */
  a: string;
  /** Owner (anonymous identity) at the time the link was issued. */
  o: string;
  /** Expiry, epoch milliseconds. */
  e: number;
}

/** Issue a token that names one attachment, its owner and an expiry. */
export function issueDownloadToken(attachmentId: string, ownerAnonymousId: string, now: number = Date.now()): { token: string; expiresAt: Date } {
  const expiresAt = now + DOWNLOAD_LINK_TTL_MS;
  const payload: LinkPayload = { a: attachmentId, o: ownerAnonymousId, e: expiresAt };
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return { token: `${body}.${sign(body)}`, expiresAt: new Date(expiresAt) };
}

/**
 * True only for a token this server issued, for this attachment and this owner, that has not
 * expired. Never throws.
 */
export function verifyDownloadToken(
  token: string | undefined,
  attachmentId: string,
  ownerAnonymousId: string,
  now: number = Date.now(),
): boolean {
  if (!token || token.length > 512) return false;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return false;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(sign(body), 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;

  let payload: LinkPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as LinkPayload;
  } catch {
    return false;
  }
  return payload.a === attachmentId && payload.o === ownerAnonymousId && typeof payload.e === 'number' && payload.e > now;
}

const MAX_FILENAME_LENGTH = 150;

/**
 * `Content-Disposition` for an attachment download (#2552). The user-supplied name cannot
 * change the header's structure: control characters (including CR and LF) are removed, path
 * separators and quotes are replaced, and the UTF-8 name is percent-encoded in `filename*`.
 * The plain `filename` is ASCII only.
 */
export function contentDispositionFor(originalName: string): string {
  const cleaned = originalName
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[\\/"]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, MAX_FILENAME_LENGTH);
  const name = cleaned === '' ? 'download' : cleaned;
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const SAFE_MIME = /^[a-z]+\/[a-z0-9][a-z0-9.+-]*$/;

/**
 * The `Content-Type` to serve. Only a well-formed type from the stored record is used; anything
 * else falls back to `application/octet-stream`, so the server never guesses from the filename.
 */
export function safeContentType(mimeType: string | null | undefined): string {
  const value = (mimeType ?? '').trim().toLowerCase();
  return SAFE_MIME.test(value) ? value : 'application/octet-stream';
}
