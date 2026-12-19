# Adding a NestJS Module Safely

How to add a feature module to `xconfess-backend`, from directory layout to
tests and Swagger docs. The examples come from the existing `bookmark` module
(`xconfess-backend/src/bookmark`), which is small and follows every
convention below. For the shorter per-endpoint checklist see
[contributing-api-endpoints.md](contributing-api-endpoints.md).

Commands are run from the repository root unless a step says otherwise.
Every command and path in this guide is checked by `npm run docs:guides:test`.

## 1. Directory layout

One folder per feature under `xconfess-backend/src/`:

```text
xconfess-backend/src/bookmark/
  bookmark.module.ts          # @Module wiring
  bookmark.controller.ts      # HTTP layer only: guards, pipes, DTOs, delegation
  bookmark.service.ts         # business logic, repository access
  bookmark.service.spec.ts    # unit tests next to the code
  dto/bookmark-list-query.dto.ts
  entities/bookmark.entity.ts
```

Name files `<feature>.<kind>.ts`. Specs live next to the file they test and end
in `.spec.ts`. Tests that need a real Postgres end in `.pg.spec.ts` (see
section 6).

## 2. Register dependencies

`xconfess-backend/src/bookmark/bookmark.module.ts`:

```ts
@Module({
  imports: [TypeOrmModule.forFeature([Bookmark, AnonymousConfession])],
  controllers: [BookmarkController],
  providers: [BookmarkService],
  exports: [BookmarkService],
})
export class BookmarkModule {}
```

Rules:

- List every entity the service injects with `@InjectRepository(...)` in
  `TypeOrmModule.forFeature([...])`. A missing entity fails at boot with
  `Nest can't resolve dependencies of BookmarkService (?)`.
- Export a provider only if another module imports it.
- Import the module once in `xconfess-backend/src/app.module.ts` (see the
  `BookmarkModule` import and its entry in the `imports` array), or in the
  parent feature module that owns it.
- Need a provider from another module? Import that module and have it export
  the provider. Do not list the other module's service in your own `providers`:
  that creates a second instance with its own state.

New entities need a migration. Follow
[CONTRIBUTOR_GUIDE.md](CONTRIBUTOR_GUIDE.md#database-migrations) and check with:

```bash
npm run backend:migration:show
npm run backend:migration:drift
```

## 3. Validate input with DTOs

`xconfess-backend/src/main.ts` installs one global `ValidationPipe` with
`whitelist: true`, `transform: true` and the shared
`validationExceptionFactory`
(`xconfess-backend/src/common/validation/validation-exception-factory.ts`).
So:

- Unknown properties are stripped before they reach your controller.
- Query and path strings are turned into DTO types only when you ask for it
  with `@Type(() => Number)`.
- Validation failures already return the standard error envelope with
  `details.fields`. Do not build your own 400 responses for DTO errors.

Example (`xconfess-backend/src/bookmark/dto/bookmark-list-query.dto.ts`):

```ts
export class BookmarkListQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}
```

Always set an upper bound on list sizes (`@Max`) and string lengths
(`@MaxLength`). Use `ParseUUIDPipe` / `ParseIntPipe` for path params.

## 4. Authorization

Guards live in `xconfess-backend/src/auth/`:

| Need | Use |
| --- | --- |
| Logged-in user | `@UseGuards(JwtAuthGuard)` from `xconfess-backend/src/auth/jwt-auth.guard.ts` |
| Optional login (public read, extra data if logged in) | `OptionalJwtAuthGuard` from `xconfess-backend/src/auth/optional-jwt-auth.guard.ts` |
| Admin only | `@UseGuards(JwtAuthGuard, AdminGuard)` (`xconfess-backend/src/auth/admin.guard.ts`), as in `xconfess-backend/src/moderation/moderation.controller.ts` |
| Sensitive admin action | add `StepUpGuard` (`xconfess-backend/src/auth/step-up.guard.ts`) |

Get the caller with `@GetUser() user: RequestUser`
(`xconfess-backend/src/auth/get-user.decorator.ts`). Never take a user id from
the body or query string for ownership decisions.

Guards prove who the caller is. Ownership still has to be checked in the
service. Pass `user.id` into the service, scope the query to it, or throw
`ForbiddenException` (example: the edit path in
`xconfess-backend/src/comment/comment.service.ts`).

Use the shared error codes in `xconfess-backend/src/common/errors/error-codes.ts`
and `AppException` (`xconfess-backend/src/common/errors/app-exception.ts`)
instead of raw `Error`.

## 5. API documentation (Swagger)

Swagger is served at `/api/docs` (set up in `xconfess-backend/src/main.ts`).
Decorate controllers the way
`xconfess-backend/src/search-discovery/search-discovery.controller.ts` does:

```ts
@ApiTags('Search Discovery')
@ApiBearerAuth()
@Controller('confessions/search/discovery')
export class SearchDiscoveryController {
  @ApiOperation({ summary: 'Save a search preset' })
  // ...
}
```

Add `@ApiProperty` / `@ApiPropertyOptional` to DTO fields. If the frontend
proxies your endpoint, CI compares the backend OpenAPI document against the
committed baseline. With the backend running locally (`npm run dev:backend`):

```bash
curl --fail --silent http://127.0.0.1:5000/api/docs-json > openapi.json
npm run api:contract:check -- --spec="$PWD/openapi.json"
rm openapi.json
```

If the check reports a difference you intended, regenerate the baseline with
`npm run api:contract:update` (same `--spec` argument) and say so in the PR.

## 6. Tests

Unit tests use `Test.createTestingModule` with repository mocks. From
`xconfess-backend/src/bookmark/bookmark.service.spec.ts`:

```ts
const module = await Test.createTestingModule({
  providers: [
    BookmarkService,
    { provide: getRepositoryToken(Bookmark), useFactory: repoMock },
    { provide: getRepositoryToken(AnonymousConfession), useFactory: repoMock },
  ],
}).compile();
```

Keep fixtures deterministic: fixed ids and fixed dates
(`new Date('2026-01-01T00:00:00Z')`), no `Math.random()` and no wall-clock
assertions. Build fixtures with factory functions, as that spec does.

Tests against a real Postgres use the isolated-database helpers in
`xconfess-backend/test/utils/reliability-postgres.ts`
(`describePostgres`, `withReliabilityDatabase`, `isolatedName`). Each test
gets its own throwaway `reliability_<unix-seconds>_<hex>` schema, which is
dropped afterwards. Schemas left over from interrupted runs are swept once they
are more than an hour old. Details: `xconfess-backend/test/utils/README.md`.

Endpoint-level e2e tests live in `xconfess-backend/test/` (for example
`xconfess-backend/test/dto-validation.spec.ts`) and use
`xconfess-backend/test/jest-e2e.json`.

## 7. Validate before opening a PR

```bash
npm run backend:lint
npm run backend:build
npm run test --workspace=xconfess-backend -- src/bookmark
npm run backend:test
```

What you should see: lint exits 0 with no output (`--quiet` hides warnings),
the build writes `xconfess-backend/dist`, and Jest reports
`Tests: N passed`. Replace `src/bookmark` with your module folder to run only
your specs.

## Checklist

- [ ] Module folder with module, controller, service, dto/, entities/, specs
- [ ] Entities listed in `TypeOrmModule.forFeature`; module imported once
- [ ] Every input goes through a DTO with bounds; path params use parse pipes
- [ ] Guards on the controller; ownership checked in the service
- [ ] Swagger decorators on controller and DTOs
- [ ] Deterministic unit tests; Postgres tests use the isolated helpers
- [ ] Migration added and checked if the schema changed
