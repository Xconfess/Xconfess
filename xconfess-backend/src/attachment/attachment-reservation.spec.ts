import { describe, expect, it } from 'vitest';
import { AttachmentStatus } from './entities/attachment.entity';
import { RESERVATION_TTL_MS, decideCompletion, reservationExpiresAt } from './attachment-reservation';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const OWNER = 'anon-owner';
const base = {
  status: AttachmentStatus.UPLOADING,
  anonymousUserId: OWNER,
  checksum: null as string | null,
  expiresAt: new Date(NOW.getTime() + RESERVATION_TTL_MS),
};
const req = (over: Partial<{ ownerAnonymousId: string | null; checksum: string; now: Date }> = {}) => ({
  ownerAnonymousId: OWNER,
  now: NOW,
  ...over,
});

describe('upload reservation expiry (#2550)', () => {
  it('gives a reservation one hour by default', () => {
    expect(reservationExpiresAt(NOW).getTime()).toBe(NOW.getTime() + RESERVATION_TTL_MS);
  });

  it('lets a client ask for an earlier expiry, never a later one', () => {
    const early = new Date(NOW.getTime() + 60_000);
    const late = new Date(NOW.getTime() + 10 * RESERVATION_TTL_MS);
    expect(reservationExpiresAt(NOW, early)).toEqual(early);
    expect(reservationExpiresAt(NOW, late).getTime()).toBe(NOW.getTime() + RESERVATION_TTL_MS);
  });
});

describe('completing a reservation (#2550)', () => {
  it('completes the caller\'s own reservation within its TTL', () => {
    expect(decideCompletion(base, req())).toEqual({ kind: 'complete' });
  });

  it('reports another user\'s reservation as not found, never as forbidden', () => {
    expect(decideCompletion(base, req({ ownerAnonymousId: 'someone-else' }))).toEqual({ kind: 'not_found' });
    expect(decideCompletion(base, req({ ownerAnonymousId: null }))).toEqual({ kind: 'not_found' });
    expect(decideCompletion(null, req())).toEqual({ kind: 'not_found' });
  });

  it('refuses a reservation that has outlived its TTL', () => {
    expect(decideCompletion({ ...base, expiresAt: new Date(NOW.getTime() - 1) }, req())).toEqual({ kind: 'expired' });
    expect(decideCompletion({ ...base, expiresAt: NOW }, req())).toEqual({ kind: 'expired' });
  });

  it('is idempotent: a retry of a completed upload changes nothing', () => {
    const done = { ...base, status: AttachmentStatus.COMPLETED, checksum: 'abc' };
    expect(decideCompletion(done, req({ checksum: 'abc' }))).toEqual({ kind: 'already_completed' });
    expect(decideCompletion(done, req())).toEqual({ kind: 'already_completed' });
    expect(decideCompletion(done, req({ checksum: 'other' }))).toEqual({ kind: 'checksum_conflict' });
  });

  it('requires the reserved checksum to be presented and to match', () => {
    const reserved = { ...base, checksum: 'abc' };
    expect(decideCompletion(reserved, req({ checksum: 'abc' }))).toEqual({ kind: 'complete' });
    expect(decideCompletion(reserved, req({ checksum: 'xyz' }))).toEqual({ kind: 'checksum_mismatch' });
    expect(decideCompletion(reserved, req())).toEqual({ kind: 'checksum_mismatch' });
  });

  it('refuses a reservation that is failed or abandoned', () => {
    expect(decideCompletion({ ...base, status: AttachmentStatus.ABANDONED }, req())).toEqual({
      kind: 'wrong_state',
      status: AttachmentStatus.ABANDONED,
    });
    expect(decideCompletion({ ...base, status: AttachmentStatus.FAILED }, req())).toEqual({
      kind: 'wrong_state',
      status: AttachmentStatus.FAILED,
    });
  });
});
