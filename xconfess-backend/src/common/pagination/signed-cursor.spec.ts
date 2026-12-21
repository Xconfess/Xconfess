import { describe, expect, it } from 'vitest';
import { CURSOR_TTL_MS, MAX_CURSOR_LENGTH, decodeSignedCursor, encodeSignedCursor } from './signed-cursor';

const NOW = Date.UTC(2026, 11, 1);
const CTX = JSON.stringify({ sort: 'newest', gender: 'any' });
const POS = { id: '42', created_at: '2026-11-30T10:00:00.000Z' };

describe('signed feed cursors (#2553)', () => {
  it('round-trips a position for the feed it was issued for', () => {
    const cursor = encodeSignedCursor(POS, CTX, NOW);
    expect(decodeSignedCursor(cursor, CTX, NOW + 1000)).toEqual(POS);
  });

  it('refuses a cursor whose body was edited', () => {
    const cursor = encodeSignedCursor(POS, CTX, NOW);
    const [body, sig] = cursor.split('.');
    const forged = Buffer.from(JSON.stringify({ p: { id: '1', created_at: 'x' }, c: 'x', e: NOW + 1e9 })).toString('base64url');
    expect(decodeSignedCursor(`${forged}.${sig}`, CTX, NOW)).toBeUndefined();
    expect(decodeSignedCursor(`${body}.AAAA`, CTX, NOW)).toBeUndefined();
  });

  it('refuses a cursor carried over to a different filter or sort', () => {
    const cursor = encodeSignedCursor(POS, CTX, NOW);
    expect(decodeSignedCursor(cursor, JSON.stringify({ sort: 'trending', gender: 'any' }), NOW)).toBeUndefined();
    expect(decodeSignedCursor(cursor, JSON.stringify({ sort: 'newest', gender: 'male' }), NOW)).toBeUndefined();
  });

  it('refuses an expired cursor', () => {
    const cursor = encodeSignedCursor(POS, CTX, NOW);
    expect(decodeSignedCursor(cursor, CTX, NOW + CURSOR_TTL_MS)).toBeUndefined();
    expect(decodeSignedCursor(cursor, CTX, NOW + CURSOR_TTL_MS - 1)).toEqual(POS);
  });

  it('refuses malformed, empty, oversized and unsigned input without throwing', () => {
    expect(decodeSignedCursor(undefined, CTX, NOW)).toBeUndefined();
    expect(decodeSignedCursor('', CTX, NOW)).toBeUndefined();
    expect(decodeSignedCursor('not-a-cursor', CTX, NOW)).toBeUndefined();
    expect(decodeSignedCursor('.', CTX, NOW)).toBeUndefined();
    expect(decodeSignedCursor('a.b.c', CTX, NOW)).toBeUndefined();
    expect(decodeSignedCursor('x'.repeat(MAX_CURSOR_LENGTH + 1), CTX, NOW)).toBeUndefined();
    const unsigned = Buffer.from(JSON.stringify({ id: '1', offset: 9999 })).toString('base64');
    expect(decodeSignedCursor(unsigned, CTX, NOW)).toBeUndefined();
  });
});
