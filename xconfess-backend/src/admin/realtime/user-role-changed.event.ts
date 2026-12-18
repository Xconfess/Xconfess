import { UserRole } from '../../user/entities/user.entity';

/**
 * Emitted (in-process, via EventEmitter2) after a user's role change has been
 * committed. Realtime gateways use it to re-evaluate privileged socket
 * sessions that were authorised against the *previous* role (#2528).
 *
 * The payload intentionally carries identifiers and role names only — never
 * tokens, emails, or free-text reasons.
 */
export const USER_ROLE_CHANGED_EVENT = 'user.role.changed';

export interface UserRoleChangedEvent {
  userId: number;
  previousRole: UserRole;
  newRole: UserRole;
}
