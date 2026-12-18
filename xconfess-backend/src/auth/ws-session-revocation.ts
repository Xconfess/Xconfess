import { SessionRevocationService } from './session-revocation.service';

/**
 * Shared WebSocket session-revocation check used by every gateway/namespace so
 * a revoked session cannot (re)connect on any of them.
 *
 * Fails closed: when a revocation service is configured, a token without a
 * numeric `iat` or a revocation lookup that errors is treated as revoked.
 * When no service is configured the check is a no-op (matches HTTP behaviour).
 */
export async function isWsSessionRevoked(
  sessionRevocationService: Pick<SessionRevocationService, 'isSessionValid'> | undefined,
  payload: { sub?: string | number; userId?: string | number; iat?: number } | null | undefined,
): Promise<boolean> {
  if (!sessionRevocationService) {
    return false;
  }
  const subject = payload?.sub ?? payload?.userId;
  if (subject === undefined || subject === null || typeof payload?.iat !== 'number') {
    return true;
  }
  try {
    return !(await sessionRevocationService.isSessionValid(subject, payload.iat));
  } catch {
    return true;
  }
}
