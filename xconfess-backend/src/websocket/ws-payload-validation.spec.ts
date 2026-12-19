/**
 * Payload validation for every client-emitted Socket.IO event (Issue #2532).
 *
 * Each inbound event is driven through its real gateway handler with
 * malformed, oversized and unknown-field payloads. A rejected payload must:
 * reach no service, join or leave no room, produce one consistent `error`
 * reply, and leave no payload value in logs.
 */
import { Logger } from '@nestjs/common';
import { AdminGateway } from '../admin/realtime/admin.gateway';
import { NotificationGateway } from '../notifications/gateways/notification.gateway';
import { ReactionsGateway } from '../reaction/reactions.gateway';
import {
  MAX_WS_PAYLOAD_BYTES,
  validateWsPayload,
  WS_EVENT_SCHEMAS,
  WsClientEvent,
} from './ws-payload-schema';

const CONFESSION_ID = '0b8f6a52-3c1d-4e7a-9f20-1a2b3c4d5e6f';
const NOTIFICATION_ID = '7d1e2f3a-4b5c-4d6e-8f70-8a9b0c1d2e3f';
/** Distinctive marker: must never surface in a log line. */
const SECRET_MARKER = 'leak-marker-2532';
const oversized = () => ({ note: 'x'.repeat(MAX_WS_PAYLOAD_BYTES + 1) });

const createSocket = (userId = '1001') =>
  ({
    id: 'socket-2532',
    data: { userId },
    handshake: { auth: {}, headers: {}, address: '127.0.0.1' },
    emit: jest.fn(),
    join: jest.fn(),
    leave: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
  }) as any;

const wsLogger = () => ({
  logSubscriptionRejected: jest.fn(),
  logSubscriptionGranted: jest.fn(),
  logEvent: jest.fn(),
  logConnection: jest.fn(),
  logDisconnection: jest.fn(),
});

/** One entry per inbound event: how to call it and what it touches. */
interface EventCase {
  event: WsClientEvent;
  valid: unknown;
  send: (client: any, payload: unknown) => unknown;
  /** Service calls that must not happen for a rejected payload. */
  sideEffects: () => jest.Mock[];
}

describe('WebSocket payload validation (#2532)', () => {
  let notificationService: Record<string, jest.Mock>;
  let notifications: NotificationGateway;
  let reactions: ReactionsGateway;
  let admin: AdminGateway;
  let warnings: unknown[][];

  beforeEach(() => {
    notificationService = {
      markAsRead: jest.fn().mockResolvedValue(undefined),
      markAllAsRead: jest.fn().mockResolvedValue(undefined),
      getUserNotifications: jest
        .fn()
        .mockResolvedValue({ notifications: [], total: 0, unreadCount: 0 }),
      shouldDeliverRealtime: jest.fn().mockResolvedValue(true),
    };
    const config: any = { get: jest.fn().mockReturnValue(undefined) };
    notifications = new NotificationGateway(
      notificationService as any,
      config,
      { verifyAsync: jest.fn() } as any,
      wsLogger() as any,
    );
    reactions = new ReactionsGateway(undefined, config, wsLogger() as any);
    admin = new AdminGateway({} as any, {} as any, wsLogger() as any, config);

    warnings = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          warnings.push(args);
        });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const cases = (): EventCase[] => [
    {
      event: 'subscribe:confession',
      valid: { confessionId: CONFESSION_ID },
      send: (c, p) => reactions.handleSubscribeToConfession(c, p),
      sideEffects: () => [],
    },
    {
      event: 'unsubscribe:confession',
      valid: { confessionId: CONFESSION_ID },
      send: (c, p) => reactions.handleUnsubscribeFromConfession(c, p),
      sideEffects: () => [],
    },
    {
      event: 'subscribe:user-notifications',
      valid: { userId: '1001' },
      send: (c, p) => notifications.handleSubscribeUserNotifications(c, p),
      sideEffects: () => [notificationService.getUserNotifications],
    },
    {
      event: 'join-notifications',
      valid: '1001',
      send: (c, p) => notifications.handleLegacyJoinNotifications(c, p),
      sideEffects: () => [notificationService.getUserNotifications],
    },
    {
      event: 'unsubscribe:user-notifications',
      valid: undefined,
      send: (c, p) => notifications.handleUnsubscribeUserNotifications(c, p),
      sideEffects: () => [],
    },
    {
      event: 'mark-read',
      valid: { notificationId: NOTIFICATION_ID },
      send: (c, p) => notifications.handleMarkRead(c, p),
      sideEffects: () => [notificationService.markAsRead],
    },
    {
      event: 'mark-all-read',
      valid: undefined,
      send: (c, p) => notifications.handleMarkAllRead(c, p),
      sideEffects: () => [notificationService.markAllAsRead],
    },
    {
      event: 'get-unread-count',
      valid: undefined,
      send: (c, p) => notifications.handleGetUnreadCount(c, p),
      sideEffects: () => [notificationService.getUserNotifications],
    },
    {
      event: 'subscribe:admin-events',
      valid: undefined,
      send: (c, p) => admin.handleAdminSubscribe(c, p),
      sideEffects: () => [],
    },
    {
      event: 'unsubscribe:admin-events',
      valid: undefined,
      send: (c, p) => admin.handleAdminUnsubscribe(c, p),
      sideEffects: () => [],
    },
  ];

  it('declares a schema for every inbound handler and nothing else', () => {
    expect(Object.keys(WS_EVENT_SCHEMAS).sort()).toEqual(
      cases()
        .map((c) => c.event)
        .sort(),
    );
  });

  const expectRejected = (c: EventCase, client: any, reason: string) => {
    expect(client.emit).toHaveBeenCalledTimes(1);
    expect(client.emit).toHaveBeenCalledWith('error', {
      message: expect.any(String),
      code: 'INVALID_PAYLOAD',
      reason,
      event: c.event,
    });
    expect(client.join).not.toHaveBeenCalled();
    expect(client.leave).not.toHaveBeenCalled();
    for (const fn of c.sideEffects()) expect(fn).not.toHaveBeenCalled();
  };

  describe.each([
    'subscribe:confession',
    'unsubscribe:confession',
    'subscribe:user-notifications',
    'join-notifications',
    'unsubscribe:user-notifications',
    'mark-read',
    'mark-all-read',
    'get-unread-count',
    'subscribe:admin-events',
    'unsubscribe:admin-events',
  ] as WsClientEvent[])('%s', (event) => {
    const get = () => cases().find((c) => c.event === event)!;

    it('accepts its valid payload', async () => {
      const c = get();
      const client = createSocket();
      await c.send(client, c.valid);
      expect(client.emit).not.toHaveBeenCalledWith(
        'error',
        expect.objectContaining({ code: 'INVALID_PAYLOAD' }),
      );
    });

    it('rejects an oversized payload', async () => {
      const c = get();
      const client = createSocket();
      await c.send(client, oversized());
      expectRejected(c, client, 'PAYLOAD_TOO_LARGE');
    });

    it('rejects unknown fields', async () => {
      const c = get();
      if (WS_EVENT_SCHEMAS[event].kind === 'scalar') return; // no fields
      const client = createSocket();
      const valid = (c.valid ?? {}) as Record<string, unknown>;
      await c.send(client, { ...valid, isAdmin: true });
      expectRejected(c, client, 'UNKNOWN_FIELD');
    });

    it.each([
      ['an array', [CONFESSION_ID]],
      ['a number', 42],
      ['a boolean', true],
    ])('rejects %s', async (_label, payload) => {
      const c = get();
      if (WS_EVENT_SCHEMAS[event].kind === 'scalar') return;
      const client = createSocket();
      await c.send(client, payload);
      expectRejected(c, client, 'PAYLOAD_NOT_OBJECT');
    });
  });

  describe('malformed identifiers', () => {
    it.each([
      ['subscribe:confession', { confessionId: 'user:1002' }],
      ['subscribe:confession', { confessionId: '../admin:events' }],
      ['subscribe:confession', { confessionId: 42 }],
      ['subscribe:confession', { confessionId: { $ne: null } }],
      ['unsubscribe:confession', { confessionId: 'not-a-uuid' }],
      ['subscribe:user-notifications', { userId: 'user:1002' }],
      ['subscribe:user-notifications', { userId: ['1001'] }],
      ['subscribe:user-notifications', { userId: -1 }],
      ['join-notifications', 'admin:events'],
      ['join-notifications', { userId: '1001' }],
      ['mark-read', { notificationId: 'abc' }],
      ['mark-read', { notificationId: 7 }],
    ] as Array<[WsClientEvent, unknown]>)(
      '%s rejects %p',
      async (event, payload) => {
        const c = cases().find((x) => x.event === event)!;
        const client = createSocket();
        await c.send(client, payload);
        expectRejected(c, client, 'INVALID_FIELD');
      },
    );

    it.each([
      ['subscribe:confession', {}],
      ['subscribe:confession', null],
      ['subscribe:confession', { confessionId: '' }],
      ['unsubscribe:confession', undefined],
      ['mark-read', {}],
      ['mark-read', null],
    ] as Array<[WsClientEvent, unknown]>)(
      '%s requires its id (%p)',
      async (event, payload) => {
        const c = cases().find((x) => x.event === event)!;
        const client = createSocket();
        await c.send(client, payload);
        expectRejected(c, client, 'MISSING_FIELD');
      },
    );
  });

  describe('room joins', () => {
    it('joins only the room of a validated confession UUID', () => {
      const client = createSocket();
      reactions.handleSubscribeToConfession(client, {
        confessionId: CONFESSION_ID.toUpperCase(),
      });
      // Normalised, so it matches the room server-side broadcasts target.
      expect(client.join).toHaveBeenCalledWith(`confession:${CONFESSION_ID}`);
    });

    it("cannot join another user's notification room by any payload shape", async () => {
      const attempts: Array<[(c: any, p: unknown) => unknown, unknown]> = [
        [
          (c, p) => notifications.handleSubscribeUserNotifications(c, p),
          { userId: '1002' },
        ],
        [
          (c, p) => notifications.handleSubscribeUserNotifications(c, p),
          { userId: 1002 },
        ],
        [(c, p) => notifications.handleLegacyJoinNotifications(c, p), '1002'],
        [(c, p) => notifications.handleLegacyJoinNotifications(c, p), 1002],
      ];
      for (const [send, payload] of attempts) {
        const client = createSocket('1001');
        await send(client, payload);
        expect(client.join).not.toHaveBeenCalled();
      }
    });

    it('accepts a numeric user id for the own room (legacy clients)', () => {
      const client = createSocket('1001');
      notifications.handleLegacyJoinNotifications(client, 1001);
      expect(client.join).toHaveBeenCalledWith('user:1001');
    });

    it('treats a __proto__ key as an unknown field', () => {
      const client = createSocket();
      reactions.handleSubscribeToConfession(
        client,
        JSON.parse(
          `{"confessionId":"${CONFESSION_ID}","__proto__":{"isAdmin":true}}`,
        ),
      );
      expect(client.join).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith(
        'error',
        expect.objectContaining({ reason: 'UNKNOWN_FIELD' }),
      );
    });
  });

  it('keeps payload values out of logs and error replies', async () => {
    const hostile: Array<[EventCase['event'], unknown]> = [
      ['subscribe:confession', { confessionId: SECRET_MARKER }],
      [
        'subscribe:confession',
        { confessionId: CONFESSION_ID, [SECRET_MARKER]: 1 },
      ],
      ['mark-read', { notificationId: SECRET_MARKER }],
      ['join-notifications', SECRET_MARKER + ':x'],
      ['subscribe:admin-events', { token: SECRET_MARKER }],
      ['mark-all-read', { note: SECRET_MARKER.repeat(200) }],
    ];
    const replies: unknown[] = [];
    for (const [event, payload] of hostile) {
      const c = cases().find((x) => x.event === event)!;
      const client = createSocket();
      await c.send(client, payload);
      replies.push(client.emit.mock.calls);
    }

    const sinks = JSON.stringify([warnings, replies]);
    expect(sinks).not.toContain(SECRET_MARKER);
    expect(warnings.length).toBeGreaterThanOrEqual(hostile.length);
  });

  describe('validateWsPayload', () => {
    it('measures size on the serialized payload, including multibyte text', () => {
      const emoji = '😀'.repeat(Math.ceil(MAX_WS_PAYLOAD_BYTES / 4) + 1);
      expect(validateWsPayload('mark-all-read', { e: emoji })).toMatchObject({
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
      });
    });

    it('treats null, undefined and {} as "no payload"', () => {
      for (const payload of [null, undefined, {}]) {
        expect(validateWsPayload('get-unread-count', payload)).toEqual({
          ok: true,
          value: {},
        });
      }
    });

    it('rejects a cyclic payload instead of throwing', () => {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(validateWsPayload('mark-all-read', cyclic)).toMatchObject({
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
      });
    });
  });
});
