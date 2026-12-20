# Troubleshooting Flaky CI Test Failures

How to tell a flaky test from a real failure in the `CI` workflow
(`.github/workflows/ci.yml`), how to reproduce it locally, how to clean up
safely, and when a retry is acceptable. Every command and path here is checked
by `npm run docs:guides:test`.

## Retry policy

A retry is a way to diagnose a failure, not to fix it.

1. A failed job may be re-run once (`gh run rerun <run-id> --failed`) to find
   out whether the failure is intermittent.
2. If it fails again, or the same test also fails on `main`, it is a real
   failure. Fix it or revert. Do not re-run a third time.
3. If it passes on re-run, it is flaky. Open an issue with the run URL, the
   failing test name and the log excerpt (section 1) before merging, and link
   it in the PR.
4. Do not add `jest.retryTimes`, Playwright `retries`, `|| true`,
   `continue-on-error`, longer sleeps or `.skip` to get a failing test green.
   Adding one needs a linked issue and a maintainer's approval.
   (`xconfess-frontend/playwright.config.ts` has no `retries` today. Existing
   conditional skips, such as `describePostgres` when no database is set, are
   environment gates, not flake workarounds.)
5. A test that has been flaky twice is quarantined only in a PR that fixes or
   removes it, never silently.

## 1. Collect logs

```bash
gh run list --branch <your-branch> --limit 5
gh run view <run-id> --log-failed > ci-failed.log
```

`--log-failed` keeps only the failing steps. Before you paste an excerpt into
an issue, take out anything that looks like a token, cookie or secret. See
[LOG_ATTACHING_GUIDE.md](LOG_ATTACHING_GUIDE.md) and
[CONTRIBUTOR_LOGS_GUIDE.md](CONTRIBUTOR_LOGS_GUIDE.md). Delete
`ci-failed.log` when you are done. Note in the issue:

- the job name (`Apps / lint, typecheck, build`, `Contracts`,
  `Database / migration smoke (PostgreSQL 16)`, ...)
- the failing test and its first error, not the last one
- whether it also fails on `main` (`gh run list --branch main --limit 5`)

Playwright keeps a trace of each failed test (`trace: 'retain-on-failure'`) in
`xconfess-frontend/test-results/` when run locally.

## 2. Reproduce locally with the CI environment

Start the same services CI uses (Postgres 16, Redis 7):

```bash
npm run dev:services
npm run services:wait
```

`compose.yaml` publishes Postgres on host port **55432**, not 5432, so set
`DB_PORT=55432` when running backend tests against it. `services:wait`
(`scripts/wait-for-services.js`) reads `DB_HOST`, `DB_PORT`, `REDIS_HOST`,
`REDIS_PORT` and waits up to `SERVICE_WAIT_TIMEOUT_MS` (default 60000).

Run tests one at a time (`--runInBand`, as CI does) and repeat a suspect test
to bring out flakiness:

```bash
for i in 1 2 3 4 5; do npm run test --workspace=xconfess-backend -- src/bookmark || break; done
```

## 3. By area

### Backend (Jest)

- CI runs `npm run backend:test:contracts`,
  `npm run test:reliability --workspace=xconfess-backend` and
  `npm run backend:test:critical-coverage` in the `apps` job.
- `test:reliability` sets `TZ=Africa/Lagos`. A test that only fails in CI
  often depends on the time zone or on the wall clock. Use fixed dates and
  inject the clock rather than comparing with `new Date()`.
- Leaked handles (open timers, sockets, BullMQ workers) make Jest hang or
  fail the next test. Close them in `afterAll` and check with:

  ```bash
  npm run test --workspace=xconfess-backend -- src/bookmark --detectOpenHandles
  ```

- Order-dependent failures: run the single file on its own. If it passes
  alone but fails in the full run, another spec is leaking module-level state
  or mocks. Use `jest.restoreAllMocks()` in `afterEach`.

### Database (PostgreSQL)

- Postgres suites (`*.pg.spec.ts`) only run when `PG_INTEGRATION=true`, or in
  CI when `DB_HOST` is set. See `describePostgres` in
  `xconfess-backend/test/utils/reliability-postgres.ts`.
- Reproduce against the compose database:

  ```bash
  PG_INTEGRATION=true DB_HOST=127.0.0.1 DB_PORT=55432 DB_USERNAME=postgres \
    DB_PASSWORD=postgres DB_NAME=xconfess \
    npm run test --workspace=xconfess-backend -- src/confession/feed-filter.property.pg.spec.ts
  ```

- Every suite should work in its own `reliability_*` schema from
  `withReliabilityDatabase`. A suite that writes to `public` will collide with
  parallel or earlier runs. That is the most common cause of "duplicate key"
  and "relation already exists" flakes.
- Migration failures in the `migration-smoke` job are almost never flaky.
  Reproduce with `npm run backend:migration:smoke` against an empty database.

### Redis

- Redis suites only run with `REDIS_INTEGRATION=true` (for example
  `xconfess-backend/src/cache/redis-outage.integration.spec.ts`).
- Flakes come from keys shared between tests. Prefix keys per test and delete
  only those keys in teardown. Never `FLUSHALL` from a test: in local
  development the same Redis holds your session and queue data.
- If CI reports `ECONNREFUSED 127.0.0.1:6379` before any test ran, the
  service was not ready yet. Check the `Wait for PostgreSQL and Redis health`
  step output first.

### Frontend

- CI runs `npm run frontend:test:a11y` (Playwright) and
  `npm run ci:apps` (lint, typecheck, build). The Jest suite
  (`npm run frontend:test`) is not a CI step today. Run it locally and compare
  with `main` in a separate worktree before saying a failure is pre-existing.
  This leaves your working tree and stashes alone:

  ```bash
  git worktree add ../xconfess-main main
  (cd ../xconfess-main && npm ci --no-audit --no-fund && npm run frontend:test -- app/api)
  git worktree remove --force ../xconfess-main
  ```

- Playwright flakes: wait for a locator or a response, never use a fixed
  `waitForTimeout`. Reproduce with
  `npx playwright test tests/e2e/accessibility-smoke.spec.ts --project=smoke --repeat-each=5`
  inside `xconfess-frontend`.
- Route-handler tests must mock `fetch`. A test that reaches a real backend
  passes or fails depending on what is running on the machine (see
  [frontend-proxy-routes.md](frontend-proxy-routes.md#5-tests)).

### Contracts

- The `contracts` job pins Rust `1.86.0` and target `wasm32v1-none`, the same
  as `xconfess-contracts/rust-toolchain.toml`. Soroban tests run in memory and
  should never be flaky. A difference between local and CI usually means a
  different toolchain or an unpinned ledger time.
- Reproduce exactly what CI runs:

  ```bash
  cd xconfess-contracts
  cargo fmt --all -- --check
  cargo clippy --workspace --all-targets -- -D warnings
  cargo test --workspace
  ```

- `bash scripts/contracts-release.sh check` failing means the WASM hashes in
  `deployments/contract-wasm-manifest.json` are stale. That is a real failure,
  not a flake. See
  [soroban-contract-testing-and-debugging.md](soroban-contract-testing-and-debugging.md).

## 4. Clean up safely

Clean up only what tests created, and only locally:

- Postgres test schemas: the helpers drop their own schema and sweep
  `reliability_*` schemas more than an hour old. To list leftovers by hand:

  ```bash
  docker compose exec postgres psql -U postgres -d xconfess \
    -c "SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'reliability\_%';"
  ```

  Drop only names that match that pattern. Never drop `public`.
- Reset the local services completely (this deletes local dev data in the
  compose volume):

  ```bash
  docker compose down -v
  npm run dev:services
  ```

- Contracts: `npm run contract:clean` removes `xconfess-contracts/target`.
- Never run cleanup commands against a shared, staging or production
  database. Check `DB_HOST` first.

## Checklist for a flaky-test report

- [ ] Run URL and job name
- [ ] First error from `gh run view --log-failed`, with secrets removed
- [ ] Passed on one re-run? Fails on `main`?
- [ ] Local reproduction command and result
- [ ] Suspected cause (time, ordering, shared state, service readiness)
- [ ] Issue opened and linked before merging
