/**
 * `METHOD /path` keys (after the global `/api` prefix) that skip CSRF checks.
 *
 * Public account-entry routes are exempt because the Next.js proxy calls them
 * server-side before a browser CSRF cookie exists. Both login routes must be
 * listed: `/api/users/login` is the documented legacy alias of
 * `/api/auth/login` and has to behave identically for proxy callers (#2527).
 */
export const CSRF_EXEMPT_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/auth/login',
  'POST /api/users/login',
  'POST /api/auth/2fa/login',
  'POST /api/auth/forgot-password',
  'POST /api/auth/reset-password',
  'POST /api/users/register',
]);
