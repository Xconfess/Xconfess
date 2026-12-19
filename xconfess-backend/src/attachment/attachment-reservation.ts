import { AttachmentStatus } from './entities/attachment.entity';

/** How long an upload reservation may stay UPLOADING before it expires (#2550). */
export const RESERVATION_TTL_MS = 60 * 60 * 1000;

/**
 * Expiry for a new reservation. A client may ask for an earlier expiry but never a later one:
 * the reservation cannot outlive RESERVATION_TTL_MS.
 */
export function reservationExpiresAt(now: Date, requested?: Date | null): Date {
  const latest = now.getTime() + RESERVATION_TTL_MS;
  const asked = requested ? requested.getTime() : latest;
  return new Date(Math.min(asked, latest));
}

/** The fields of an attachment that decide whether it may be completed. */
export interface ReservationView {
  status: AttachmentStatus;
  anonymousUserId: string | null;
  checksum: string | null;
  expiresAt: Date | null;
}

export interface CompletionRequest {
  /** The anonymous identity of the caller, derived on the server. */
  ownerAnonymousId: string | null;
  checksum?: string;
  now: Date;
}

export type CompletionDecision =
  /** Not the caller's reservation, or no such reservation. Reported the same way, so ids cannot be probed. */
  | { kind: 'not_found' }
  /** Reserved and within its TTL: mark it completed. */
  | { kind: 'complete' }
  /** Already completed with the same checksum (or none given): a retry, so nothing changes. */
  | { kind: 'already_completed' }
  /** Already completed, but with a different checksum. */
  | { kind: 'checksum_conflict' }
  /** The reservation outlived its TTL: it is abandoned and left to cleanup. */
  | { kind: 'expired' }
  /** The upload's checksum does not match the one reserved for it. */
  | { kind: 'checksum_mismatch' }
  /** Failed or abandoned reservations cannot be completed. */
  | { kind: 'wrong_state'; status: AttachmentStatus };

export function decideCompletion(attachment: ReservationView | null, request: CompletionRequest): CompletionDecision {
  if (attachment === null || attachment.anonymousUserId === null || attachment.anonymousUserId !== request.ownerAnonymousId) {
    return { kind: 'not_found' };
  }

  if (attachment.status === AttachmentStatus.COMPLETED) {
    if (request.checksum === undefined || request.checksum === attachment.checksum) {
      return { kind: 'already_completed' };
    }
    return { kind: 'checksum_conflict' };
  }

  if (attachment.status !== AttachmentStatus.UPLOADING) {
    return { kind: 'wrong_state', status: attachment.status };
  }

  if (attachment.expiresAt !== null && attachment.expiresAt.getTime() <= request.now.getTime()) {
    return { kind: 'expired' };
  }

  // A checksum reserved at creation must be presented again, and must match.
  if (attachment.checksum !== null && request.checksum !== attachment.checksum) {
    return { kind: 'checksum_mismatch' };
  }

  return { kind: 'complete' };
}
