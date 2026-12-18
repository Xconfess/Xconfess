import { AddressInfo } from 'net';
import { io, Socket } from 'socket.io-client';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { Test, TestingModule } from '@nestjs/testing';
import { NotificationGateway } from './notification.gateway';
import { NotificationService } from '../services/notification.service';
import { WebSocketLogger } from '../../websocket/websocket.logger';
import { SessionRevocationService } from '../../auth/session-revocation.service';

/**
 * #2529 — private notifications that were queued (waiting in the bounded
 * fanout queue) or in flight (mid-delivery) when the recipient's account
 * ownership changed must not reach a socket that is no longer authorised.
 *
 * Runs a real Socket.IO server and real clients; only persistence is faked.
 * "Ownership change" is modelled the way the app models it: the account's
 * sessions are revoked (password reset / account recovery / deactivation)
 * or the account itself is deactivated or deleted.
 */

const JWT_SECRET = 'WS_OWNERSHIP_TEST_SECRET';
const SETTLE_MS = 250;
const settle = (ms = SETTLE_MS) => new Promise((r) => setTimeout(r, ms));

interface Deferred {
  promise: Promise<boolean>;
  resolve: (value: boolean) => void;
}
const deferred = (): Deferred => {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((r) => (resolve = r));
  return { promise, resolve };
};

describe('NotificationGateway delivery after account ownership changes (#2529)', () => {
  let app: INestApplication;
  let gateway: NotificationGateway;
  let jwtService: JwtService;
  let sessionRevocation: SessionRevocationService;
  let serverUrl: string;
  const activeAccounts = new Set<number>();
  const cache = new Map<string, unknown>();
  const open: Socket[] = [];
  const notificationService = {
    getUserNotifications: jest.fn(),
    shouldDeliverRealtime: jest.fn(),
    isRecipientAuthorized: jest.fn(),
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        JwtModule.register({
          secret: JWT_SECRET,
          signOptions: { expiresIn: '1d' },
        }),
      ],
      providers: [
        NotificationGateway,
        {
          // Real revocation logic over an in-memory cache + user table.
          provide: SessionRevocationService,
          useFactory: () =>
            new SessionRevocationService(
              {
                findOne: jest.fn(async ({ where }: any) =>
                  activeAccounts.has(Number(where.id))
                    ? { id: Number(where.id) }
                    : null,
                ),
              } as any,
              {
                get: jest.fn(async (key: string) => cache.get(key)),
                set: jest.fn(async (key: string, value: unknown) => {
                  cache.set(key, value);
                }),
                del: jest.fn(async (key: string) => {
                  cache.delete(key);
                }),
              } as any,
            ),
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, fallback?: unknown) =>
              key === 'NOTIFICATION_FANOUT_CONCURRENCY' ? 1 : fallback,
            ),
          },
        },
        {
          provide: WebSocketLogger,
          useValue: {
            logSubscriptionGranted: jest.fn(),
            logSubscriptionRejected: jest.fn(),
          },
        },
        { provide: NotificationService, useValue: notificationService },
      ],
    }).compile();

    gateway = moduleFixture.get(NotificationGateway);
    jwtService = moduleFixture.get(JwtService);
    sessionRevocation = moduleFixture.get(SessionRevocationService);

    app = moduleFixture.createNestApplication();
    app.useWebSocketAdapter(new IoAdapter(app));
    await app.init();
    await app.listen(0);
    serverUrl = `http://127.0.0.1:${((app.getHttpServer() as any).address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    cache.clear();
    activeAccounts.clear();
    activeAccounts.add(1);
    activeAccounts.add(2);
    notificationService.getUserNotifications.mockResolvedValue({
      notifications: [],
      unreadCount: 1,
    });
    notificationService.shouldDeliverRealtime.mockResolvedValue(true);
    notificationService.isRecipientAuthorized.mockImplementation(
      async (userId: string) => activeAccounts.has(Number(userId)),
    );
  });

  afterEach(async () => {
    open.splice(0).forEach((s) => s.close());
    await settle(100);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** Signs a token whose `iat` is safely before any later revocation. */
  function tokenFor(userId: number): string {
    return jwtService.sign({
      sub: String(userId),
      username: `u${userId}`,
      iat: Math.floor(Date.now() / 1000) - 5,
    });
  }

  async function connect(userId: number, token = tokenFor(userId)) {
    const socket = io(`${serverUrl}/notifications`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    open.push(socket);
    const received: unknown[] = [];
    const revoked: any[] = [];
    socket.on('new-notification', (n) => received.push(n));
    socket.on('subscription:revoked', (p) => revoked.push(p));
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    // Let the server finish joining the user room.
    await settle(50);
    return { socket, received, revoked };
  }

  it('baseline: delivers to the recipient sockets that are still authorised', async () => {
    const tab1 = await connect(1);
    const tab2 = await connect(1);
    const other = await connect(2);

    await gateway.sendNotificationToUser('1', { id: 'n-ok', userId: '1' });
    await settle();

    expect(tab1.received).toEqual([{ id: 'n-ok', userId: '1' }]);
    expect(tab2.received).toEqual([{ id: 'n-ok', userId: '1' }]);
    expect(other.received).toEqual([]);
  });

  it('does not deliver a queued notification after the recipient sessions are revoked', async () => {
    const victim = await connect(1);

    // Occupy the single fanout slot so the next notification has to queue.
    const gate = deferred();
    notificationService.shouldDeliverRealtime.mockImplementationOnce(
      () => gate.promise,
    );
    const blocker = gateway.sendNotificationToUser('2', { id: 'n-blocker' });
    const queued = gateway.sendNotificationToUser('1', {
      id: 'n-queued',
      userId: '1',
    });
    await settle(50);
    expect(gateway.getFanoutSnapshot().queued).toBe(1);

    // Ownership change while the notification waits in the queue.
    await sessionRevocation.revokeUserSessions(1);

    gate.resolve(true);
    await Promise.all([blocker, queued]);
    await settle();

    expect(victim.received).toEqual([]);
    expect(victim.revoked).toEqual([
      expect.objectContaining({ channel: 'user:1', reason: 'session_revoked' }),
    ]);
    expect(victim.socket.connected).toBe(false);
  });

  it('does not deliver an in-flight notification after the recipient sessions are revoked', async () => {
    const victim = await connect(1);

    const gate = deferred();
    notificationService.shouldDeliverRealtime.mockImplementationOnce(
      () => gate.promise,
    );
    const inFlight = gateway.sendNotificationToUser('1', {
      id: 'n-in-flight',
      userId: '1',
    });
    await settle(50);
    expect(gateway.getFanoutSnapshot().active).toBe(1);

    await sessionRevocation.revokeUserSessions(1);

    gate.resolve(true);
    await inFlight;
    await settle();

    expect(victim.received).toEqual([]);
    expect(victim.socket.connected).toBe(false);
  });

  it('delivers only to a session established after the ownership change', async () => {
    const stale = await connect(1);
    await sessionRevocation.revokeUserSessions(1);
    await settle(1100); // `iat` has one-second resolution.

    const fresh = await connect(
      1,
      jwtService.sign({ sub: '1', username: 'u1' }),
    );

    await gateway.sendNotificationToUser('1', { id: 'n-after', userId: '1' });
    await settle();

    expect(stale.received).toEqual([]);
    expect(stale.socket.connected).toBe(false);
    expect(fresh.received).toEqual([{ id: 'n-after', userId: '1' }]);
    expect(fresh.socket.connected).toBe(true);
  });

  it('does not deliver a queued notification once the account is deactivated or deleted', async () => {
    const victim = await connect(1);

    const gate = deferred();
    notificationService.shouldDeliverRealtime.mockImplementationOnce(
      () => gate.promise,
    );
    const blocker = gateway.sendNotificationToUser('2', { id: 'n-blocker' });
    const queued = gateway.sendNotificationToUser('1', {
      id: 'n-queued',
      userId: '1',
    });
    await settle(50);

    activeAccounts.delete(1);

    gate.resolve(true);
    await Promise.all([blocker, queued]);
    await settle();

    expect(notificationService.isRecipientAuthorized).toHaveBeenCalledWith('1');
    expect(victim.received).toEqual([]);
  });

  it('does not deliver a notification addressed to a different recipient', async () => {
    const victim = await connect(1);

    await gateway.sendNotificationToUser('1', { id: 'n-wrong', userId: '2' });
    await settle();

    expect(victim.received).toEqual([]);
  });

  it('evicts a socket in the room that is not owned by the recipient', async () => {
    const owner = await connect(1);
    const intruder = await connect(2);

    // Simulate stale room membership (e.g. from a re-keyed identity).
    const [intruderServerSocket] = await (gateway.server as any)
      .in('user:2')
      .fetchSockets();
    intruderServerSocket.join('user:1');
    await settle(50);

    await gateway.sendNotificationToUser('1', { id: 'n-private', userId: '1' });
    await settle();

    expect(owner.received).toEqual([{ id: 'n-private', userId: '1' }]);
    expect(intruder.received).toEqual([]);
    expect(intruder.revoked).toEqual([
      expect.objectContaining({
        channel: 'user:1',
        reason: 'recipient_mismatch',
      }),
    ]);
  });

  it('keeps logs free of notification content when suppressing delivery', async () => {
    await connect(1);
    await sessionRevocation.revokeUserSessions(1);
    const wsLogger = (gateway as any).wsLogger as {
      logSubscriptionRejected: jest.Mock;
    };
    const loggerWarn = jest.spyOn((gateway as any).logger, 'warn');
    wsLogger.logSubscriptionRejected.mockClear();

    await gateway.sendNotificationToUser('1', {
      id: 'n-secret',
      userId: '1',
      message: 'TOP-SECRET-CONFESSION-TEXT',
    });
    await settle();

    const logged = JSON.stringify([
      wsLogger.logSubscriptionRejected.mock.calls,
      loggerWarn.mock.calls,
    ]);
    expect(wsLogger.logSubscriptionRejected).toHaveBeenCalled();
    expect(logged).not.toContain('TOP-SECRET-CONFESSION-TEXT');
    loggerWarn.mockRestore();
  });
});
