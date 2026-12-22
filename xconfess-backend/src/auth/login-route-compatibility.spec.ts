import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { RecoveryCodeService } from './recovery-code.service';
import { StepUpService } from './step-up.service';
import { UserPublicController } from '../user/user-public.controller';
import { UserService } from '../user/user.service';
import { UserRole } from '../user/entities/user.entity';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';
import { ThrottlerExceptionFilter } from '../common/filters/throttler-exception.filter';
import { validationExceptionFactory } from '../common/validation/validation-exception-factory';
import { CSRF_EXEMPT_ROUTES } from '../common/csrf/csrf-exempt-routes';

/**
 * #2527 — `POST /api/users/login` (legacy, documented) and
 * `POST /api/auth/login` must stay interchangeable for the cookie-backed
 * Next.js proxy: same status, body, cookies, error mapping and redirect
 * behaviour for success and failure cases.
 *
 * Boots both real controllers with the same global prefix, validation pipe,
 * exception filters and throttler guard as `main.ts`; only AuthService's
 * persistence is faked.
 */

const AUTH_LOGIN = '/api/auth/login';
const LEGACY_LOGIN = '/api/users/login';
const PASSWORD = 'correct-horse-battery';

const account = {
  id: 42,
  username: 'alice_42',
  role: UserRole.USER,
  is_active: true,
  email: 'alice@example.com',
  notificationPreferences: {},
  privacy: {
    isDiscoverable: true,
    canReceiveReplies: true,
    showReactions: true,
    dataProcessingConsent: true,
  },
  createdAt: new Date('2026-04-25T10:00:00.000Z'),
  updatedAt: new Date('2026-04-25T10:00:00.000Z'),
};

/** Strips the per-request fields of the error envelope. */
const stable = (body: Record<string, unknown>) => {
  const { timestamp, path, requestId, ...rest } = body ?? {};
  return rest;
};

describe('Legacy login route compatibility (#2527)', () => {
  let app: INestApplication;
  let totpEnabled: boolean;
  let loginFailure: Error | null;
  const jwtService = new JwtService({ secret: 'login-compat-secret' });

  const authService = {
    userService: {
      findByEmail: jest.fn(async () => ({ id: account.id, totpEnabled })),
    },
    validateUser: jest.fn(async (email: string, password: string) =>
      email === account.email && password === PASSWORD ? account : null,
    ),
    login: jest.fn(async () => {
      if (loginFailure) throw loginFailure;
      return {
        access_token: jwtService.sign({ sub: account.id }),
        anonymousUserId: 'anon-compat-1',
        user: account,
      };
    }),
  };

  /**
   * `withThrottler` mirrors the global ThrottlerGuard from AppModule. It is
   * off for the contract cases (which send more than 5 logins per route) and
   * on for the dedicated rate-limit case.
   */
  const bootstrap = async (withThrottler: boolean) => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1_000 }])],
      controllers: [AuthController, UserPublicController],
      providers: [
        { provide: AuthService, useValue: authService },
        { provide: UserService, useValue: {} },
        { provide: StepUpService, useValue: {} },
        { provide: RecoveryCodeService, useValue: {} },
        {
          provide: ConfigService,
          useValue: { get: (_key: string, fallback?: unknown) => fallback },
        },
        ...(withThrottler
          ? [{ provide: APP_GUARD, useClass: ThrottlerGuard }]
          : []),
      ],
    }).compile();

    const nestApp = moduleRef.createNestApplication({ logger: false });
    nestApp.setGlobalPrefix('api');
    nestApp.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        exceptionFactory: validationExceptionFactory,
      }),
    );
    nestApp.useGlobalFilters(
      new AllExceptionsFilter(),
      new HttpExceptionFilter(),
      new ThrottlerExceptionFilter(),
    );
    await nestApp.init();
    return nestApp;
  };

  const both = (body: unknown) =>
    Promise.all([
      request(app.getHttpServer())
        .post(AUTH_LOGIN)
        .send(body as object),
      request(app.getHttpServer())
        .post(LEGACY_LOGIN)
        .send(body as object),
    ]);

  const expectSameTransport = (
    canonical: request.Response,
    legacy: request.Response,
  ) => {
    expect(legacy.status).toBe(canonical.status);
    // The backend never sets cookies or redirects on login: the Next.js proxy
    // owns the session cookie. Both routes must leave that to the proxy.
    expect(canonical.headers['set-cookie']).toBeUndefined();
    expect(legacy.headers['set-cookie']).toBeUndefined();
    expect(canonical.headers.location).toBeUndefined();
    expect(legacy.headers.location).toBeUndefined();
    for (const res of [canonical, legacy]) {
      expect(res.status >= 300 && res.status < 400).toBe(false);
    }
    expect(legacy.headers['content-type']).toBe(
      canonical.headers['content-type'],
    );
  };

  beforeAll(async () => {
    app = await bootstrap(false);
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    totpEnabled = false;
    loginFailure = null;
    jest.clearAllMocks();
  });

  describe('success', () => {
    it('returns 200 with the same documented body on both routes', async () => {
      const [canonical, legacy] = await both({
        email: account.email,
        password: PASSWORD,
      });

      expectSameTransport(canonical, legacy);
      expect(canonical.status).toBe(200);
      expect(Object.keys(legacy.body).sort()).toEqual(
        ['access_token', 'anonymousUserId', 'user'].sort(),
      );
      expect(legacy.body.user).toEqual(canonical.body.user);
      expect(legacy.body.anonymousUserId).toBe(canonical.body.anonymousUserId);
      // Tokens differ per request but both must be usable bearer tokens.
      for (const res of [canonical, legacy]) {
        expect(jwtService.verify(res.body.access_token).sub).toBe(account.id);
        expect(JSON.stringify(res.body)).not.toMatch(
          /password|emailEncrypted|emailIv|emailTag|resetToken/i,
        );
      }
    });

    it('normalises email casing identically on both routes', async () => {
      const [canonical, legacy] = await both({
        email: '  Alice@Example.COM ',
        password: PASSWORD,
      });

      expect(canonical.status).toBe(200);
      expect(legacy.status).toBe(200);
      expect(authService.validateUser).toHaveBeenNthCalledWith(
        1,
        account.email,
        PASSWORD,
      );
      expect(authService.validateUser).toHaveBeenNthCalledWith(
        2,
        account.email,
        PASSWORD,
      );
    });

    it('returns the same two-factor challenge (and no token) on both routes', async () => {
      totpEnabled = true;

      const [canonical, legacy] = await both({
        email: account.email,
        password: PASSWORD,
      });

      expectSameTransport(canonical, legacy);
      expect(canonical.status).toBe(200);
      expect(canonical.body).toEqual({
        twoFactorRequired: true,
        userId: account.id,
      });
      expect(legacy.body).toEqual(canonical.body);
      expect(authService.login).not.toHaveBeenCalled();
    });
  });

  describe('failure', () => {
    it.each([
      ['wrong password', { email: account.email, password: 'nope' }],
      ['unknown account', { email: 'ghost@example.com', password: PASSWORD }],
    ])(
      'maps %s to the same 401 envelope on both routes',
      async (_label, body) => {
        const [canonical, legacy] = await both(body);

        expectSameTransport(canonical, legacy);
        expect(canonical.status).toBe(401);
        expect(stable(legacy.body)).toEqual(stable(canonical.body));
        expect(canonical.body.code).toBeDefined();
        // Never echo credentials back to the proxy.
        expect(JSON.stringify(legacy.body)).not.toContain(body.password);
      },
    );

    it.each([
      ['missing password', { email: account.email }],
      ['missing email', { password: PASSWORD }],
      ['malformed email', { email: 'not-an-email', password: PASSWORD }],
      ['empty body', {}],
    ])(
      'maps %s to the same 400 validation envelope on both routes',
      async (_label, body) => {
        const [canonical, legacy] = await both(body);

        expectSameTransport(canonical, legacy);
        expect(canonical.status).toBe(400);
        expect(stable(legacy.body)).toEqual(stable(canonical.body));
        expect(authService.validateUser).not.toHaveBeenCalled();
      },
    );

    it('maps unexpected login errors to the same 400 envelope on both routes', async () => {
      loginFailure = new Error('database unavailable');

      const [canonical, legacy] = await both({
        email: account.email,
        password: PASSWORD,
      });

      expectSameTransport(canonical, legacy);
      expect(canonical.status).toBe(400);
      expect(stable(legacy.body)).toEqual(stable(canonical.body));
    });
  });

  describe('rate limiting', () => {
    let throttledApp: INestApplication;

    beforeAll(async () => {
      throttledApp = await bootstrap(true);
    });

    afterAll(async () => {
      await throttledApp?.close();
    });

    it('applies the same per-route login throttle (5/min) and 429 envelope', async () => {
      const hit = (path: string) =>
        request(throttledApp.getHttpServer())
          .post(path)
          .send({ email: account.email, password: 'nope' });

      const statuses = async (path: string) => {
        const out: number[] = [];
        let last: request.Response | undefined;
        for (let i = 0; i < 6; i += 1) {
          last = await hit(path);
          out.push(last.status);
        }
        return { out, last: last! };
      };

      const canonical = await statuses(AUTH_LOGIN);
      const legacy = await statuses(LEGACY_LOGIN);

      expect(canonical.out).toEqual([401, 401, 401, 401, 401, 429]);
      expect(legacy.out).toEqual(canonical.out);
      expectSameTransport(canonical.last, legacy.last);
      expect(stable(legacy.last.body)).toEqual(stable(canonical.last.body));
    });
  });

  it('exempts both login routes from CSRF so the server-side proxy can call either', () => {
    expect(CSRF_EXEMPT_ROUTES.has(`POST ${AUTH_LOGIN}`)).toBe(true);
    expect(CSRF_EXEMPT_ROUTES.has(`POST ${LEGACY_LOGIN}`)).toBe(true);
  });

  it('keeps credentials and tokens out of logs on both routes', async () => {
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
      (level) => jest.spyOn(Logger.prototype, level).mockImplementation(),
    );
    try {
      loginFailure = new Error('database unavailable');
      await both({ email: account.email, password: PASSWORD });
      loginFailure = null;
      const [ok] = await both({ email: account.email, password: PASSWORD });

      const logged = JSON.stringify(spies.map((s) => s.mock.calls));
      expect(logged).not.toContain(PASSWORD);
      expect(logged).not.toContain(ok.body.access_token);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
