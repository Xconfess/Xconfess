import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as jwt from 'jsonwebtoken';
import { AdminGateway } from '../admin/realtime/admin.gateway';
import { NotificationGateway } from '../notifications/gateways/notification.gateway';
import { ReactionsGateway } from '../reaction/reactions.gateway';
import { UserRole } from '../user/entities/user.entity';
import {
  createJwtModuleSecretProvider,
  DEFAULT_JWT_ROTATION_OVERLAP_SECONDS,
} from './jwt-secret-rotation';

const CURRENT = 'ws-rotation-current-secret-with-at-least-thirty-two-chars';
const PREVIOUS = 'ws-rotation-previous-secret-with-at-least-thirty-two-chars';
const OVERLAP = DEFAULT_JWT_ROTATION_OVERLAP_SECONDS;

type Namespace = 'admin' | 'notifications' | 'reactions';
type Connect = (token: string) => Promise<{ accepted: boolean; reason?: string }>;

function configService(values: Record<string, unknown>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

function buildJwt(values: Record<string, unknown>): JwtService {
  return new JwtService({
    secret: values.JWT_SECRET as string,
    secretOrKeyProvider: createJwtModuleSecretProvider(configService(values)),
    signOptions: { expiresIn: '1d' },
  });
}

function socket(token: string) {
  return {
    id: 'sock-1',
    data: {} as Record<string, unknown>,
    handshake: { auth: { token }, headers: {} as Record<string, string> },
    emit: jest.fn(),
    join: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
  };
}

function harness(
  values: Record<string, unknown>,
  revocation?: { isSessionValid: jest.Mock },
): Record<Namespace, Connect> {
  const jwtService = buildJwt(values);
  const wsLogger = {
    logSubscriptionRejected: jest.fn(),
    logSubscriptionGranted: jest.fn(),
    logAuthFailure: jest.fn(),
  } as any;

  const admin = new AdminGateway(
    jwtService,
    { findById: jest.fn().mockResolvedValue({ id: 7, role: UserRole.ADMIN }) } as any,
    wsLogger,
    configService(values),
    revocation as any,
  );
  const reactions = new ReactionsGateway(
    jwtService,
    configService(values),
    wsLogger,
    revocation as any,
  );
  const notifications = new NotificationGateway(
    {} as any,
    configService(values),
    jwtService,
    wsLogger,
    undefined,
    undefined,
    revocation as any,
  );
  let middleware: (s: any, next: (e?: Error) => void) => Promise<void>;
  notifications.afterInit({
    use: (fn: typeof middleware) => (middleware = fn),
    engine: { opts: {} },
  } as any);

  return {
    admin: async (token) => {
      const client = socket(token);
      await admin.handleConnection(client as any);
      return { accepted: !client.disconnect.mock.calls.length };
    },
    reactions: async (token) => {
      const client = socket(token);
      await reactions.handleConnection(client as any);
      const rejected = client.disconnect.mock.calls.length > 0;
      const authError = client.emit.mock.calls.find((c) => c[0] === 'auth_error');
      return { accepted: !rejected, reason: authError?.[1]?.reason };
    },
    notifications: async (token) => {
      const client = socket(token);
      const error = await new Promise<Error | undefined>((resolve) =>
        void middleware(client, resolve),
      );
      return { accepted: !error };
    },
  };
}

const NAMESPACES: Namespace[] = ['admin', 'notifications', 'reactions'];
const now = () => Math.floor(Date.now() / 1000);
const baseConfig = {
  JWT_SECRET: CURRENT,
  JWT_PREVIOUS_SECRET: PREVIOUS,
  JWT_SECRET_ROTATION_OVERLAP_SECONDS: OVERLAP,
  FRONTEND_URL: 'http://localhost:3000',
};

describe('JWT signing-key rotation with WebSocket namespaces', () => {
  describe.each(NAMESPACES)('%s namespace', (ns) => {
    it('accepts a socket authenticated with the current key', async () => {
      const token = jwt.sign({ sub: 7 }, CURRENT, { expiresIn: '1h' });
      expect((await harness(baseConfig)[ns](token)).accepted).toBe(true);
    });

    it('accepts a pre-rotation token (previous key) inside the overlap window', async () => {
      const token = jwt.sign({ sub: 7 }, PREVIOUS, { expiresIn: '1h' });
      expect((await harness(baseConfig)[ns](token)).accepted).toBe(true);
    });

    it('rejects a previous-key token once the overlap window has closed', async () => {
      const token = jwt.sign(
        { sub: 7, iat: now() - OVERLAP - 60, exp: now() + 3600 },
        PREVIOUS,
      );
      expect((await harness(baseConfig)[ns](token)).accepted).toBe(false);
    });

    it('rejects previous-key tokens when no previous secret is configured', async () => {
      const token = jwt.sign({ sub: 7 }, PREVIOUS, { expiresIn: '1h' });
      const { JWT_PREVIOUS_SECRET: _omit, ...noPrevious } = baseConfig;
      expect((await harness(noPrevious)[ns](token)).accepted).toBe(false);
    });

    it('rejects an expired token even when signed with a valid key', async () => {
      const token = jwt.sign({ sub: 7, iat: now() - 120, exp: now() - 60 }, CURRENT);
      expect((await harness(baseConfig)[ns](token)).accepted).toBe(false);
    });

    it('rejects a token signed with an unknown key', async () => {
      const token = jwt.sign({ sub: 7 }, 'some-other-secret-that-is-not-configured', {
        expiresIn: '1h',
      });
      expect((await harness(baseConfig)[ns](token)).accepted).toBe(false);
    });

    it('does not let a revoked session reconnect, with either key', async () => {
      const revocation = { isSessionValid: jest.fn().mockResolvedValue(false) };
      const h = harness(baseConfig, revocation);
      for (const secret of [CURRENT, PREVIOUS]) {
        const token = jwt.sign({ sub: 7 }, secret, { expiresIn: '1h' });
        expect((await h[ns](token)).accepted).toBe(false);
      }
      expect(revocation.isSessionValid).toHaveBeenCalledWith(7, expect.any(Number));
    });

    it('accepts a non-revoked session when revocation is configured', async () => {
      const revocation = { isSessionValid: jest.fn().mockResolvedValue(true) };
      const token = jwt.sign({ sub: 7 }, PREVIOUS, { expiresIn: '1h' });
      expect((await harness(baseConfig, revocation)[ns](token)).accepted).toBe(true);
    });

    it('fails closed when the revocation lookup is unavailable', async () => {
      const revocation = {
        isSessionValid: jest.fn().mockRejectedValue(new Error('redis down')),
      };
      const token = jwt.sign({ sub: 7 }, CURRENT, { expiresIn: '1h' });
      expect((await harness(baseConfig, revocation)[ns](token)).accepted).toBe(false);
    });
  });

  it('behaves identically across all namespaces for the same tokens', async () => {
    const tokens = {
      current: jwt.sign({ sub: 7 }, CURRENT, { expiresIn: '1h' }),
      previous: jwt.sign({ sub: 7 }, PREVIOUS, { expiresIn: '1h' }),
      retired: jwt.sign({ sub: 7, iat: now() - OVERLAP - 60, exp: now() + 3600 }, PREVIOUS),
      expired: jwt.sign({ sub: 7, iat: now() - 120, exp: now() - 60 }, CURRENT),
    };
    const h = harness(baseConfig);
    for (const token of Object.values(tokens)) {
      const outcomes = await Promise.all(NAMESPACES.map(async (ns) => (await h[ns](token)).accepted));
      expect(new Set(outcomes).size).toBe(1);
    }
  });

  it('keeps an already-connected socket authenticated; only reconnects re-verify', async () => {
    // Before rotation completes the old token is valid; after the overlap closes
    // the same token cannot be used to reconnect.
    const issuedAt = now() - OVERLAP + 30;
    const token = jwt.sign({ sub: 7, iat: issuedAt, exp: now() + 3600 }, PREVIOUS);
    const h = harness(baseConfig);
    expect((await h.notifications(token)).accepted).toBe(true);

    jest.useFakeTimers().setSystemTime(Date.now() + 120_000);
    try {
      const later = harness(baseConfig);
      expect((await later.notifications(token)).accepted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('never logs the token or signing keys on rejected sockets', async () => {
    const token = jwt.sign({ sub: 7 }, 'unknown-secret-not-configured-anywhere', { expiresIn: '1h' });
    const spies = ['log', 'warn', 'error', 'debug', 'verbose'].map((m) =>
      jest.spyOn(require('@nestjs/common').Logger.prototype, m).mockImplementation(() => undefined),
    );
    await Promise.all(NAMESPACES.map((ns) => harness(baseConfig)[ns](token)));
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    for (const secret of [token, CURRENT, PREVIOUS]) {
      expect(logged).not.toContain(secret);
    }
    spies.forEach((s) => s.mockRestore());
  });
});
