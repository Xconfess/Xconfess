# Frontend Proxy Route Inventory

The frontend talks to the backend through Next.js App Router handlers under
`xconfess-frontend/app/api`. Proxy routes should keep browser requests same-origin,
forward cookies or authorization headers when present, and normalize failures through
`createApiErrorResponse`, `proxyError`, or `normalizeApiError`.

## Update checklist

- Run `rg --files xconfess-frontend/app/api | sort` after adding or removing a proxy route.
- Add the new route family below with its backend target and credential behavior.
- Prefer `xconfess-frontend/app/lib/api/errors.ts` for client-side fetch failures and
  `xconfess-frontend/lib/apiErrorHandler.ts` for App Router JSON error responses.

## Route families

| Frontend route family | Backend target | Credentials and notes |
| --- | --- | --- |
| `/api/auth/session` | `/api/auth/session`, with fallback to `/api/auth/me` and login handling | Cookie/session aware; returns normalized auth errors for `AuthProvider`. |
| `/api/users/register` | `/api/users/register` | Validates `BACKEND_API_URL` and uses normalized API error responses. |
| `/api/users/profile`, `/api/users/profile/summary`, `/api/users/privacy-settings`, `/api/users/notification-preferences`, `/api/users/stats` | Matching `/api/users/...` backend routes | Same-origin browser calls; proxy responses should preserve backend status and user-safe messages. Settings pages must surface failures through `normalizeApiError`. |
| `/api/users/[id]/public-profile`, `/api/users/[id]/confessions`, `/api/users/[id]/activities` | Matching `/api/users/:id/...` backend routes | Public/profile data proxies; use centralized API error responses. |
| `/api/confessions`, `/api/confessions/search`, `/api/confessions/[id]` | `/api/confessions...` | Confession list/detail/search proxies; normalize confession payloads where route handlers reshape data. |
| `/api/confessions/[id]/react`, `/report`, `/anchor`, `/tips/stats`, `/tips/verify` | Matching confession action routes | Action routes forward request bodies and preserve backend validation/rate-limit failures. |
| `/api/comments/[confessionId]`, `/api/comments/by-confession/[confessionId]` | `/api/comments...` | Comment proxies should use `buildProxyErrorResponse`/`internalProxyErrorResponse` for backend failures. |
| `/api/notifications`, `/api/notifications/[id]/read`, `/api/notifications/read-all`, `/api/notifications/preference` | Matching `/api/notifications...` routes | Requires authenticated cookies; callers should include credentials on browser fetches. |
| `/api/data-export/request`, `/api/data-export/history`, `/api/data-export/[id]/redownload`, `/api/export/jobs/[userId]` | Matching data-export backend routes | User-owned export flows; preserve backend status for authorization and not-found states. |
| `/api/analytics`, `/api/analytics/trending`, `/api/trending` | `/api/analytics...` and trending endpoints | Some routes reshape dashboard payloads; backend fetch failures must remain normalized JSON. |
| `/api/feature-flags`, `/api/feature-flags/[name]`, `/rollback`, `/check/[name]` | Matching feature-flag backend routes | Admin/protected flows; keep status codes intact for authorization failures. |
| `/api/dm/[userId]` | Direct-message backend route | Authenticated message proxy; never expose backend stack traces. |
| `/api/health/ready` | `/api/health/ready` | Local readiness proxy; useful for frontend diagnostics. |
| `/api/og` | Frontend-only Open Graph image route | Not a backend proxy. |

## Compatibility policy (#2232)

To keep the proxy layer and the backend from drifting apart:

- **Non-breaking** (safe to ship without coordinating both sides): adding a new
  optional request field, adding a new response field, adding a new route,
  loosening a validation rule.
- **Breaking** (requires updating the matching proxy route in the same PR, or a
  deprecation period below): removing/renaming a response field a proxy reads,
  changing a field's type or meaning, removing a route, narrowing validation
  that a proxy already relies on passing through.
- **Deprecation handling**: when a breaking change can't land atomically with
  its proxy update, the backend route keeps serving the old shape, adds the new
  shape under a new path or version, and the old shape is removed only after
  every proxy route consuming it has migrated. Note the deprecation and its
  removal target in this file's route family table.

### Checklist for route changes

- [ ] Does this change add, remove, or reshape a field a proxy route reads?
- [ ] If breaking, is the matching proxy route (table above) updated in this PR?
- [ ] If the proxy can't update yet, is the old response shape still served
      and the deprecation noted in the table above?
- [ ] Does `normalizeApiError`/`createApiErrorResponse` still cover the
      route's error shape unchanged?

## Error normalization

Client-side API modules should normalize failed `fetch` responses with
`normalizeApiError` from `xconfess-frontend/app/lib/api/errors.ts`. App Router
proxy handlers should return JSON via `createApiErrorResponse` or the named
helpers in `xconfess-frontend/app/lib/utils/proxyError.ts`; avoid new ad-hoc
`new Response(JSON.stringify({ error }))` blocks.

## Deployment smoke test

The deployed smoke suite exercises the frontend readiness and public traction
proxies, anonymous session handling, and the register route's method guard. It
accepts the intentional readiness mapping (`200` when ready, `503` when a
dependency is degraded) while requiring the public proxy to return JSON without
sensitive fields.

Run its deterministic local regression tests (no services or secrets required):

```bash
npm run deploy:smoke:test
```

To exercise a deployment, pass only public base URLs. The script does not print
headers or credentials and skips mutations unless explicitly enabled:

```bash
SMOKE_FRONTEND_URL=https://frontend.example \
SMOKE_BACKEND_URL=https://backend.example \
npm run deploy:smoke
```

## Writing a proxy route

The conventions below are what a new route under `xconfess-frontend/app/api`
should follow. Examples come from `xconfess-frontend/app/api/confessions/route.ts`
and `xconfess-frontend/app/lib/api/proxy.ts`. Every command and path in this
file is checked by `npm run docs:guides:test`.

### 1. File layout

```text
xconfess-frontend/app/api/<resource>/route.ts            # GET/POST/... handlers
xconfess-frontend/app/api/<resource>/[id]/route.ts       # dynamic segment
xconfess-frontend/app/api/<resource>/__tests__/*.test.ts # route tests
```

Export one async function per HTTP method you support. Return a standard 405
for the rest. The helper builds the `Allow` header and the
`METHOD_NOT_ALLOWED` body for you:

```ts
import { methodNotAllowedHandlers } from "@/app/lib/api/proxy";

export const { PUT, PATCH, DELETE } = methodNotAllowedHandlers(["GET", "POST"]);
```

### 2. Backend URL resolution

Do not build backend URLs by hand. Use `resolveBackendRoute`:

```ts
import { resolveBackendRoute } from "@/app/lib/api/proxy";

const backend = resolveBackendRoute(request, `/confessions?${backendParams}`);
const response = await fetch(backend.url, { headers });
```

What it does (see `xconfess-frontend/app/lib/api/proxy.ts`):

- Reads the base URL from `getApiBaseUrl()` in
  `xconfess-frontend/app/lib/config.ts`. On the server that is
  `BACKEND_API_URL`, normalised so it ends in `/api`. If it is not set,
  it falls back to `http://localhost:5000/api`.
- Refuses to proxy to itself. If `BACKEND_API_URL` points at the frontend's own
  host (or `FRONTEND_URL`, `NEXT_PUBLIC_APP_URL`, `VERCEL_URL`, ...), it throws
  with `code: 'BACKEND_API_URL_SELF_REFERENCE'` and `status: 503` instead of
  looping.
- Returns a `requestId` (from `x-request-id`, or a new one) that you should
  forward so frontend and backend logs can be matched up.

`proxy.ts` imports `server-only`, so importing it into a client component
fails the build. That is on purpose: `BACKEND_API_URL` is a private server
variable. Browser code may only read `NEXT_PUBLIC_*` variables, and those must
never hold credentials. The full variable list is in
[environment-variables.md](environment-variables.md).

### 3. Forwarding cookies and auth headers

Forward only what the backend needs, and only from the incoming request:

```ts
const forwardHeaders: Record<string, string> = {
  "Content-Type": "application/json",
  "x-request-id": correlationId,
};

const clientCookie = request.headers.get("cookie");
const csrfToken = request.headers.get("x-xsrf-token");
if (clientCookie) forwardHeaders.cookie = clientCookie;
if (csrfToken) forwardHeaders["x-xsrf-token"] = csrfToken;
```

When the backend sets a session cookie, pass `set-cookie` back so the browser
stores it on the frontend origin:

```ts
...(response.headers.get("set-cookie")
  ? { "set-cookie": response.headers.get("set-cookie")! }
  : {}),
```

Rules:

- The proxy is a pipe, not a gatekeeper. Authorization is decided by the
  backend guards (`JwtAuthGuard`, `AdminGuard`, ...). Do not skip the
  backend call because the frontend thinks the user is allowed, and do not add
  a service token or a "trusted proxy" header that lets requests skip those
  guards.
- Never put tokens, cookies or user ids in the URL or query string. Use
  headers or the body.
- Never hard-code a token or secret in a route. Never log cookie or
  authorization header values.
- Do not forward arbitrary client headers (`...request.headers`). Copy the
  named ones you need.

### 4. Error handling

Turn every failure into a safe JSON error with `createApiErrorResponse` from
`xconfess-frontend/lib/apiErrorHandler.ts`:

```ts
if (!response.ok) {
  const errorData = await response.json().catch(() => ({}));
  return createApiErrorResponse(errorData, {
    status: response.status,
    upstreamResponse: response,          // forwards Retry-After on 429
    correlationId,
    fallbackMessage: "Failed to create confession",
    route: "POST /api/confessions",
  });
}
```

and wrap the whole handler:

```ts
} catch (error) {
  return createApiErrorResponse(error, {
    status: 500,
    correlationId,
    fallbackMessage: "Backend service unreachable",
    route: "GET /api/confessions",
  });
}
```

`normalizeApiError` hides the message of raw runtime errors (fetch failures,
JSON parse errors, `TypeError`s), so upstream HTML, internal hostnames or
stack traces never reach the browser. Errors that carry a numeric `status`
keep their message. That is how the 503 `BACKEND_API_URL_SELF_REFERENCE`
message gets through. Parse the upstream body with `.catch(() => ({}))` and
never return `await response.text()` straight to the client. The named
helpers in `xconfess-frontend/app/lib/utils/proxyError.ts` wrap the same
behaviour for comment routes.

### 5. Tests

Two existing suites to copy:

- `xconfess-frontend/app/api/confessions/__tests__/route.methodNotAllowed.test.ts`
  checks the 405 handlers, the `Allow` header and the error code.
- `xconfess-frontend/app/api/__tests__/proxy.malformed-upstream.test.ts`
  mocks `resolveBackendRoute` to a fixed fake host, feeds the route truncated
  JSON, HTML, empty and wrong-shape bodies, and checks that the response
  contains none of the leak markers (the fake secret, the internal host,
  `<html`, stack text).

Conventions:

- Mock `global.fetch` per test and restore it in `afterEach`. Never call a
  real backend from a unit test.
- Use obviously fake values (`http://internal-backend.svc:5000`,
  `req-fixed`). Do not paste real tokens, even expired ones.
- Keep fixtures static (fixed ids, fixed request ids) so failures can be
  reproduced.

Run them:

```bash
npm run frontend:test -- app/api
npm run frontend:lint
npm run frontend:typecheck
```

Expected: the two suites cited above print `PASS`, and lint and typecheck
exit 0. Jest prints a `Tests: N passed` summary for the `app/api` folder.
If any suite there also fails on `main`, mention it in your PR rather than
hiding it (see
[flaky-ci-troubleshooting.md](flaky-ci-troubleshooting.md)).

CI also checks every proxy route against the backend OpenAPI document. To
run that check locally, start the backend (`npm run dev:backend`) and then:

```bash
curl --fail --silent http://127.0.0.1:5000/api/docs-json > openapi.json
npm run api:contract-drift -- --spec="$PWD/openapi.json"
rm openapi.json
```

Expected: the script exits 0 and lists no unmatched proxy routes.

### Route authoring checklist

- [ ] Route under `xconfess-frontend/app/api/`, 405 for unsupported methods
- [ ] Backend URL from `resolveBackendRoute`, never a literal host
- [ ] Only named headers forwarded; `set-cookie` passed back when needed
- [ ] No credentials in code, URLs or logs; no authorization done in the proxy
- [ ] All failures go through `createApiErrorResponse`
- [ ] Tests mock `fetch` with deterministic fixtures, including a malformed-upstream case
