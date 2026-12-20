// src/moderation/moderation-concurrency.ts
import { ModerationStatus } from './ai-moderation.service';

/**
 * Optimistic-concurrency preconditions for a moderation state transition
 * (issue #2554).
 *
 * A moderator acts on the copy of a moderation item they last loaded. If a
 * second moderator changed that item in the meantime, applying the first
 * moderator's action would silently overwrite the newer state ("lost
 * update"). Callers therefore echo back what they saw:
 *
 *  - `expectedState`: the `moderationStatus` they acted on.
 *  - `expectedUpdatedAt`: the item's `updatedAt` value (the version token).
 *
 * Both are optional so existing clients keep working, but any supplied
 * precondition is enforced while the row is locked; a mismatch is a stale
 * write and is rejected with HTTP 409 (`code: CONFLICT`,
 * `details.reason: 'stale_version'`).
 */
export interface ModerationTransitionPreconditions {
  expectedState?: ModerationStatus;
  expectedUpdatedAt?: string | Date;
}

export const STALE_MODERATION_VERSION_REASON = 'stale_version';

export class StaleModerationVersionError extends Error {
  constructor(
    public readonly currentState: ModerationStatus,
    public readonly currentUpdatedAt: Date | null,
  ) {
    super(
      'Moderation item was changed by another moderator; reload it and retry.',
    );
    this.name = 'StaleModerationVersionError';
  }
}

function toEpochMs(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Throws {@link StaleModerationVersionError} when any supplied precondition
 * does not match the persisted row. Must be called while the row is locked
 * (or inside the same conditional write) so the check and the write are
 * atomic.
 */
export function assertFreshModerationVersion(
  current: { moderationStatus: ModerationStatus; updatedAt?: Date | null },
  preconditions?: ModerationTransitionPreconditions,
): void {
  if (!preconditions) return;

  const { expectedState, expectedUpdatedAt } = preconditions;
  const currentUpdatedAt = current.updatedAt ?? null;

  if (
    expectedState !== undefined &&
    expectedState !== current.moderationStatus
  ) {
    throw new StaleModerationVersionError(
      current.moderationStatus,
      currentUpdatedAt,
    );
  }

  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null) {
    const expectedMs = toEpochMs(expectedUpdatedAt);
    const currentMs = toEpochMs(currentUpdatedAt);
    if (expectedMs === null || currentMs === null || expectedMs !== currentMs) {
      throw new StaleModerationVersionError(
        current.moderationStatus,
        currentUpdatedAt,
      );
    }
  }
}
