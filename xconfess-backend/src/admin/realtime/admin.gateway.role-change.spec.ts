import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AdminGateway } from './admin.gateway';
import { USER_ROLE_CHANGED_EVENT } from './user-role-changed.event';
import { UserRole } from '../../user/entities/user.entity';
import { UserService } from '../../user/user.service';
import { WebSocketLogger } from '../../websocket/websocket.logger';
import { WsJwtGuard } from '../../auth/guards/ws-jwt.guard';
import { WsRolesGuard } from '../../auth/guards/ws-roles.guard';

/**
 * #2528 — admin sockets authenticate at connection time; a role change made
 * while the socket is connected must revoke (demotion) or allow (promotion)
 * privileged admin events based on the *current* role.
 */

const mockWsLogger = () => ({
  logSubscriptionRejected: jest.fn(),
  logSubscriptionGranted: jest.fn(),
  logEvent: jest.fn(),
});

const connectedSocket = (id: string, userId: number) => ({
  id,
  data: { userId, user: { id: userId, role: UserRole.ADMIN } },
  emit: jest.fn(),
  leave: jest.fn(),
  disconnect: jest.fn(),
});

const handshakeClient = (id: string) => ({
  id,
  handshake: { auth: { token: 'jwt' }, headers: {} },
  data: {} as Record<string, any>,
  disconnect: jest.fn(),
  join: jest.fn(),
  emit: jest.fn(),
});

/** Mutable "database" so tests can change a user's role mid-session. */
const createUserStore = (initial: Record<number, UserRole>) => {
  const roles = { ...initial };
  return {
    roles,
    userService: {
      findById: jest.fn(async (id: number) =>
        roles[id]
          ? { id, username: `u${id}`, role: roles[id], is_active: true }
          : null,
      ),
    },
  };
};

const buildGateway = (userService: any, wsLogger = mockWsLogger()) => {
  const jwt: any = {
    verify: jest.fn((token: string) => ({ sub: token.split(':')[1] ?? '42' })),
  };
  const gateway = new AdminGateway(
    jwt,
    userService,
    wsLogger as any,
    {} as any,
  );
  return { gateway, jwt, wsLogger };
};

const wsContext = (client: any, handler: (...args: any[]) => any) =>
  ({
    switchToWs: () => ({ getClient: () => client, getData: () => ({}) }),
    getHandler: () => handler,
    getClass: () => AdminGateway,
  }) as unknown as ExecutionContext;

/** Runs the same guard chain Nest runs for `subscribe:admin-events`. */
const invokeGuardedAdminHandler = async (
  client: any,
  userService: any,
  handler = AdminGateway.prototype.handleAdminSubscribe,
) => {
  const jwtGuard = new WsJwtGuard(
    {
      verifyAsync: jest
        .fn()
        .mockResolvedValue({ sub: String(client.data.userId) }),
    } as any,
    userService,
  );
  const rolesGuard = new WsRolesGuard(new Reflector());
  const ctx = wsContext(client, handler);
  return (await jwtGuard.canActivate(ctx)) && rolesGuard.canActivate(ctx);
};

describe('AdminGateway role changes on connected sockets (#2528)', () => {
  describe('demotion', () => {
    it('revokes room membership and disconnects every socket the demoted admin holds', async () => {
      const { gateway, wsLogger } = buildGateway({});
      const demotedTab1 = connectedSocket('s-demoted-1', 42);
      const demotedTab2 = connectedSocket('s-demoted-2', 42);
      const otherAdmin = connectedSocket('s-other', 7);
      (gateway as any).server = {
        fetchSockets: jest
          .fn()
          .mockResolvedValue([demotedTab1, otherAdmin, demotedTab2]),
      };

      await gateway.handleUserRoleChanged({
        userId: 42,
        previousRole: UserRole.ADMIN,
        newRole: UserRole.USER,
      });

      for (const socket of [demotedTab1, demotedTab2]) {
        expect(socket.emit).toHaveBeenCalledWith(
          'subscription:revoked',
          expect.objectContaining({
            channel: 'admin:events',
            reason: 'role_changed',
          }),
        );
        expect(socket.leave).toHaveBeenCalledWith('admin:events');
        expect(socket.disconnect).toHaveBeenCalledWith(true);
      }
      expect(otherAdmin.emit).not.toHaveBeenCalled();
      expect(otherAdmin.leave).not.toHaveBeenCalled();
      expect(otherAdmin.disconnect).not.toHaveBeenCalled();
      expect(wsLogger.logSubscriptionRejected).toHaveBeenCalledTimes(2);
      expect(wsLogger.logSubscriptionRejected).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 42, channel: 'admin:events' }),
      );
    });

    it('also revokes when an admin is demoted to moderator', async () => {
      const { gateway } = buildGateway({});
      const socket = connectedSocket('s-mod', 5);
      (gateway as any).server = {
        fetchSockets: jest.fn().mockResolvedValue([socket]),
      };

      await gateway.handleUserRoleChanged({
        userId: 5,
        previousRole: UserRole.ADMIN,
        newRole: UserRole.MODERATOR,
      });

      expect(socket.disconnect).toHaveBeenCalledWith(true);
    });

    it('the demoted socket no longer receives admin broadcasts', async () => {
      const { gateway } = buildGateway({});
      const roomMembers = new Map<string, ReturnType<typeof connectedSocket>>();
      const demoted = connectedSocket('s-demoted', 42);
      const stillAdmin = connectedSocket('s-admin', 7);
      demoted.leave.mockImplementation(() => roomMembers.delete(demoted.id));
      roomMembers.set(demoted.id, demoted);
      roomMembers.set(stillAdmin.id, stillAdmin);
      (gateway as any).server = {
        fetchSockets: jest.fn(async () => [...roomMembers.values()]),
        to: jest.fn(() => ({
          emit: (event: string, payload: unknown) =>
            roomMembers.forEach((s) => s.emit(event, payload)),
        })),
      };

      await gateway.handleUserRoleChanged({
        userId: 42,
        previousRole: UserRole.ADMIN,
        newRole: UserRole.USER,
      });
      gateway.emitNewReport({ id: 'report-1' });

      expect(stillAdmin.emit).toHaveBeenCalledWith(
        'new-report',
        expect.objectContaining({ id: 'report-1' }),
      );
      expect(demoted.emit).not.toHaveBeenCalledWith(
        'new-report',
        expect.anything(),
      );
    });

    it('rejects privileged admin event invocation using the current role, not the role cached at connect', async () => {
      const store = createUserStore({ 42: UserRole.ADMIN });
      const client = {
        ...handshakeClient('s-live'),
        data: { userId: 42, user: { id: 42, role: UserRole.ADMIN } },
      };

      await expect(
        invokeGuardedAdminHandler(client, store.userService),
      ).resolves.toBe(true);

      store.roles[42] = UserRole.USER; // demoted while still connected

      await expect(
        invokeGuardedAdminHandler(client, store.userService),
      ).resolves.toBe(false);
      await expect(
        invokeGuardedAdminHandler(
          client,
          store.userService,
          AdminGateway.prototype.handleAdminUnsubscribe,
        ),
      ).resolves.toBe(false);
      expect(client.data.user.role).toBe(UserRole.USER);
      expect(client.emit).toHaveBeenCalledWith(
        'subscription:rejected',
        expect.objectContaining({
          reason: expect.stringContaining('Insufficient permissions'),
        }),
      );
    });

    it('fails closed when the current role cannot be loaded', async () => {
      const client = {
        ...handshakeClient('s-db-down'),
        data: { userId: 42, user: { id: 42, role: UserRole.ADMIN } },
      };
      const failingUserService = {
        findById: jest.fn().mockRejectedValue(new Error('db unavailable')),
      };

      await expect(
        invokeGuardedAdminHandler(client, failingUserService),
      ).resolves.toBe(false);
      expect(client.data.user).toBeUndefined();
    });

    it('fails closed when the account no longer exists', async () => {
      const store = createUserStore({});
      const client = {
        ...handshakeClient('s-deleted'),
        data: { userId: 42, user: { id: 42, role: UserRole.ADMIN } },
      };

      await expect(
        invokeGuardedAdminHandler(client, store.userService),
      ).resolves.toBe(false);
      expect(client.data.user).toBeUndefined();
    });

    it('forces re-authentication: a reconnect after demotion is rejected', async () => {
      const store = createUserStore({ 42: UserRole.ADMIN });
      const { gateway } = buildGateway(store.userService);

      const before = handshakeClient('s-before');
      await gateway.handleConnection(before as any);
      expect(before.join).toHaveBeenCalledWith('admin:events');

      store.roles[42] = UserRole.USER;

      const after = handshakeClient('s-after');
      await gateway.handleConnection(after as any);
      expect(after.join).not.toHaveBeenCalled();
      expect(after.disconnect).toHaveBeenCalledWith(true);
    });

    it('does not throw into the caller when socket lookup fails', async () => {
      const { gateway } = buildGateway({});
      (gateway as any).server = {
        fetchSockets: jest.fn().mockRejectedValue(new Error('adapter down')),
      };

      await expect(
        gateway.handleUserRoleChanged({
          userId: 42,
          previousRole: UserRole.ADMIN,
          newRole: UserRole.USER,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe('promotion', () => {
    it('does not touch existing sockets', async () => {
      const { gateway } = buildGateway({});
      const fetchSockets = jest.fn();
      (gateway as any).server = { fetchSockets };

      await gateway.handleUserRoleChanged({
        userId: 7,
        previousRole: UserRole.USER,
        newRole: UserRole.ADMIN,
      });

      expect(fetchSockets).not.toHaveBeenCalled();
    });

    it('is rejected before promotion and admitted on the next connection after promotion', async () => {
      const store = createUserStore({ 7: UserRole.USER });
      const { gateway } = buildGateway(store.userService);

      const before = handshakeClient('s-before');
      before.handshake.auth.token = 'jwt:7';
      await gateway.handleConnection(before as any);
      expect(before.disconnect).toHaveBeenCalledWith(true);
      expect(before.join).not.toHaveBeenCalled();

      store.roles[7] = UserRole.ADMIN;

      const after = handshakeClient('s-after');
      after.handshake.auth.token = 'jwt:7';
      await gateway.handleConnection(after as any);
      expect(after.disconnect).not.toHaveBeenCalled();
      expect(after.join).toHaveBeenCalledWith('admin:events');
      expect(after.data.user).toEqual({ id: 7, role: UserRole.ADMIN });
    });

    it('allows privileged invocation once the current role is admin', async () => {
      const store = createUserStore({ 7: UserRole.USER });
      const client = {
        ...handshakeClient('s-promoted'),
        data: { userId: 7, user: { id: 7, role: UserRole.USER } },
      };

      await expect(
        invokeGuardedAdminHandler(client, store.userService),
      ).resolves.toBe(false);

      store.roles[7] = UserRole.ADMIN;

      await expect(
        invokeGuardedAdminHandler(client, store.userService),
      ).resolves.toBe(true);
    });
  });

  it('is wired to the user.role.changed event through EventEmitter2', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      providers: [
        AdminGateway,
        { provide: JwtService, useValue: {} },
        { provide: UserService, useValue: {} },
        { provide: WebSocketLogger, useValue: mockWsLogger() },
        { provide: ConfigService, useValue: {} },
      ],
    }).compile();
    await moduleRef.init();

    try {
      const gateway = moduleRef.get(AdminGateway);
      const socket = connectedSocket('s-wired', 42);
      (gateway as any).server = {
        fetchSockets: jest.fn().mockResolvedValue([socket]),
      };

      await moduleRef.get(EventEmitter2).emitAsync(USER_ROLE_CHANGED_EVENT, {
        userId: 42,
        previousRole: UserRole.ADMIN,
        newRole: UserRole.USER,
      });

      expect(socket.disconnect).toHaveBeenCalledWith(true);
    } finally {
      await moduleRef.close();
    }
  });
});
