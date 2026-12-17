// src/moderation/moderation-state-machine.ts
import { ModerationStatus } from './ai-moderation.service';

const ALLOWED_TRANSITIONS: Record<ModerationStatus, ModerationStatus[]> = {
  [ModerationStatus.PENDING]: [
    ModerationStatus.APPROVED,
    ModerationStatus.FLAGGED,
    ModerationStatus.REJECTED,
  ],
  [ModerationStatus.APPROVED]: [ModerationStatus.FLAGGED],
  [ModerationStatus.FLAGGED]: [
    ModerationStatus.ESCALATED,
    ModerationStatus.RESOLVED,
    ModerationStatus.HIDDEN,
    ModerationStatus.REJECTED,
  ],
  [ModerationStatus.ESCALATED]: [
    ModerationStatus.RESOLVED,
    ModerationStatus.HIDDEN,
    ModerationStatus.REJECTED,
  ],
  [ModerationStatus.RESOLVED]: [ModerationStatus.FLAGGED],
  [ModerationStatus.HIDDEN]: [ModerationStatus.RESOLVED],
  [ModerationStatus.REJECTED]: [ModerationStatus.PENDING],
};

export class InvalidModerationTransitionError extends Error {
  constructor(
    public readonly from: ModerationStatus,
    public readonly to: ModerationStatus,
  ) {
    super(`Invalid moderation transition: ${from} -> ${to}`);
    this.name = 'InvalidModerationTransitionError';
  }
}

export class TerminalModerationTransitionError extends Error {
  constructor(
    public readonly from: ModerationStatus,
    public readonly to: ModerationStatus,
  ) {
    super(`Cannot transition out of terminal state ${from} without an override: ${from} -> ${to}`);
    this.name = 'TerminalModerationTransitionError';
  }
}

/** States that end a review and must not be reopened by a normal transition. */
export const TERMINAL_MODERATION_STATES: ReadonlySet<ModerationStatus> = new Set([
  ModerationStatus.RESOLVED,
  ModerationStatus.HIDDEN,
  ModerationStatus.REJECTED,
]);

export function isTerminalModerationState(state: ModerationStatus): boolean {
  return TERMINAL_MODERATION_STATES.has(state);
}

export interface TransitionOptions {
  /** Explicitly allow reopening a terminal state (privileged operation). */
  allowReopen?: boolean;
}

export function assertValidTransition(
  from: ModerationStatus,
  to: ModerationStatus,
  options: TransitionOptions = {},
): void {
  if (from === to) {
    throw new InvalidModerationTransitionError(from, to);
  }
  const allowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new InvalidModerationTransitionError(from, to);
  }
  if (isTerminalModerationState(from) && !options.allowReopen) {
    throw new TerminalModerationTransitionError(from, to);
  }
}

export function getAllowedNextStates(
  from: ModerationStatus,
): ModerationStatus[] {
  return ALLOWED_TRANSITIONS[from] ?? [];
}