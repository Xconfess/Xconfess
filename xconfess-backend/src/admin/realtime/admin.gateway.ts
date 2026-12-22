import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { UserService } from '../../user/user.service';
import { Logger, Optional, UseGuards } from '@nestjs/common';
import { SessionRevocationService } from '../../auth/session-revocation.service';
import { isWsSessionRevoked } from '../../auth/ws-session-revocation';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { UserRole } from '../../user/entities/user.entity';
import { WsJwtGuard } from '../../auth/guards/ws-jwt.guard';
import { WsRolesGuard } from '../../auth/guards/ws-roles.guard';
import { WsRoles } from '../../auth/decorators/ws-roles.decorator';
import { WebSocketLogger } from '../../websocket/websocket.logger';
import { JwtPayload } from '../../auth/interfaces/jwt-payload.interface';
import {
  USER_ROLE_CHANGED_EVENT,
  UserRoleChangedEvent,
} from './user-role-changed.event';
import { WsSubscriptionLimiter } from '../../websocket/ws-subscription-limiter';
import {
  rejectInvalidWsPayload,
  validateWsPayload,
} from '../../websocket/ws-payload-schema';

const ADMIN_ROOM = 'admin:events';

interface SocketAuthPayload {
  token?: string;
}

interface AdminSocketJwtPayload extends Partial<JwtPayload> {
  userId?: number | string;
}

interface AdminSocketData {
  userId?: number;
  user?: { id: number; role: UserRole };
}

/**
 * CORS origin is intentionally omitted from the decorator — it is supplied at
 * the adapter level (WebSocketAdapter) from the FRONTEND_URL env variable.
 * Hardcoding origin: '*' here would bypass that policy for the admin namespace.
 */
@WebSocketGateway({ namespace: 'admin' })
export class AdminGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(AdminGateway.name);
  private readonly subscriptionLimiter = new WsSubscriptionLimiter();

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwtService: JwtService,
    private readonly userService: UserService,
    private readonly wsLogger: WebSocketLogger,
    private readonly configService: ConfigService,
    @Optional()
    private readonly sessionRevocationService?: SessionRevocationService,
  ) {}

  private extractSocketToken(client: Socket): string | null {
    const auth = client.handshake.auth as SocketAuthPayload | undefined;
    if (typeof auth?.token === 'string' && auth.token.length > 0) {
      return auth.token;
    }

    const authorizationHeader = client.handshake.headers.authorization;
    if (typeof authorizationHeader !== 'string') return null;

    const token = authorizationHeader.replace(/^Bearer\s+/i, '');
    return token.length > 0 ? token : null;
  }

  private resolveJwtUserId(payload: AdminSocketJwtPayload): number | null {
    const candidate = payload.sub ?? payload.userId;
    if (candidate === undefined || candidate === null || candidate === '')
      return null;

    const userId =
      typeof candidate === 'number'
        ? candidate
        : Number.parseInt(String(candidate), 10);

    return Number.isFinite(userId) ? userId : null;
  }

  private getSocketData(client: Socket): AdminSocketData {
    return client.data as unknown as AdminSocketData;
  }

  async handleConnection(@ConnectedSocket() client: Socket) {
    try {
      const token = this.extractSocketToken(client);

      if (!token) {
        this.wsLogger.logSubscriptionRejected({
          socketId: client.id,
          channel: ADMIN_ROOM,
          reason: 'No authentication token provided',
        });
        client.disconnect(true);
        return;
      }

      const payload = this.jwtService.verify<AdminSocketJwtPayload>(token);
      if (await isWsSessionRevoked(this.sessionRevocationService, payload)) {
        this.wsLogger.logSubscriptionRejected({
          socketId: client.id,
          channel: ADMIN_ROOM,
          reason: 'Session revoked',
        });
        client.disconnect(true);
        return;
      }
      const userId = this.resolveJwtUserId(payload);

      if (userId === null) {
        this.wsLogger.logSubscriptionRejected({
          socketId: client.id,
          channel: ADMIN_ROOM,
          reason: 'Invalid token payload — userId could not be resolved',
        });
        client.disconnect(true);
        return;
      }

      const user = await this.userService.findById(userId);
      if (user?.role !== UserRole.ADMIN) {
        this.wsLogger.logSubscriptionRejected({
          socketId: client.id,
          userId,
          channel: ADMIN_ROOM,
          reason: `Insufficient role — got '${user?.role ?? 'none'}', required '${UserRole.ADMIN}'`,
        });
        client.disconnect(true);
        return;
      }

      const socketData = this.getSocketData(client);
      socketData.userId = userId;
      socketData.user = { id: userId, role: user.role };

      await client.join(ADMIN_ROOM);

      this.wsLogger.logSubscriptionGranted({
        socketId: client.id,
        userId,
        channel: ADMIN_ROOM,
      });
      this.logger.log(`Admin connected: ${userId} (${client.id})`);
    } catch (e) {
      this.wsLogger.logSubscriptionRejected({
        socketId: client.id,
        channel: ADMIN_ROOM,
        reason: e instanceof Error ? e.message : 'unknown auth error',
      });
      this.logger.warn(
        `Admin socket auth failed (${client.id}): ${e instanceof Error ? e.message : 'unknown'}`,
      );
      client.disconnect(true);
    }
  }

  handleDisconnect(@ConnectedSocket() client: Socket) {
    this.subscriptionLimiter.release(client.id);
    const socketData = this.getSocketData(client);
    this.logger.log(
      `Admin disconnected: ${socketData.userId ?? 'unknown'} (${client.id})`,
    );
  }

  /**
   * Admin sockets are authorised once, at connection time. When an admin is
   * demoted while connected, every socket they hold on this namespace must
   * stop receiving admin broadcasts immediately (#2528): we tell the client
   * why, remove it from the admin room, and force it to re-authenticate by
   * disconnecting it. A later reconnect is re-checked against the current
   * role in {@link handleConnection}.
   *
   * Promotions need no socket work here: a non-admin is never left connected
   * to this namespace, so a promoted user simply connects again and is
   * admitted on the fresh role check.
   */
  @OnEvent(USER_ROLE_CHANGED_EVENT)
  async handleUserRoleChanged(event: UserRoleChangedEvent): Promise<void> {
    if (!event || event.newRole === UserRole.ADMIN) {
      return;
    }

    try {
      await this.revokeAdminSocketsForUser(Number(event.userId));
    } catch (e) {
      // Never let a listener failure bubble into the role-change request.
      this.logger.error(
        `Failed to revoke admin sockets after role change for user ${event.userId}: ${
          e instanceof Error ? e.message : 'unknown'
        }`,
      );
    }
  }

  private async revokeAdminSocketsForUser(userId: number): Promise<number> {
    if (!this.server || !Number.isFinite(userId)) {
      return 0;
    }

    const sockets = await this.server.fetchSockets();
    let revoked = 0;

    for (const socket of sockets) {
      const socketData = (socket.data ?? {}) as AdminSocketData;
      if (Number(socketData.userId) !== userId) {
        continue;
      }

      socket.emit('subscription:revoked', {
        channel: ADMIN_ROOM,
        reason: 'role_changed',
        timestamp: new Date().toISOString(),
      });
      socket.leave(ADMIN_ROOM);
      socket.disconnect(true);
      revoked += 1;

      this.wsLogger.logSubscriptionRejected({
        socketId: socket.id,
        userId,
        channel: ADMIN_ROOM,
        reason: 'Role changed — admin access revoked',
      });
    }

    if (revoked > 0) {
      this.logger.log(
        `Revoked ${revoked} admin socket(s) for user ${userId} after role change`,
      );
    }

    return revoked;
  }

  @UseGuards(WsJwtGuard, WsRolesGuard)
  @WsRoles(UserRole.ADMIN)
  @SubscribeMessage('subscribe:admin-events')
  handleAdminSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: unknown,
  ) {
    const limit = this.subscriptionLimiter.allow(client.id);
    if (!limit.allowed) {
      client.emit('subscription:rejected', limit.payload);
      return;
    }
    const result = validateWsPayload('subscribe:admin-events', data);
    if (!result.ok) {
      rejectInvalidWsPayload(
        client,
        this.logger,
        'subscribe:admin-events',
        result,
      );
      return;
    }
    const userId = this.getSocketData(client).userId;
    this.wsLogger.logSubscriptionGranted({
      socketId: client.id,
      userId,
      channel: ADMIN_ROOM,
    });
    void client.join(ADMIN_ROOM);
    client.emit('subscription:confirmed', {
      channel: ADMIN_ROOM,
      timestamp: new Date().toISOString(),
    });
  }

  @UseGuards(WsJwtGuard, WsRolesGuard)
  @WsRoles(UserRole.ADMIN)
  @SubscribeMessage('unsubscribe:admin-events')
  async handleAdminUnsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() data?: unknown,
  ) {
    const limit = this.subscriptionLimiter.allow(client.id);
    if (!limit.allowed) {
      client.emit('subscription:rejected', limit.payload);
      return;
    }
    const result = validateWsPayload('unsubscribe:admin-events', data);
    if (!result.ok) {
      rejectInvalidWsPayload(
        client,
        this.logger,
        'unsubscribe:admin-events',
        result,
      );
      return;
    }
    const socketData = this.getSocketData(client);
    await client.leave(ADMIN_ROOM);
    this.logger.log(
      `Admin ${socketData.userId} left ${ADMIN_ROOM} (${client.id})`,
    );
    client.emit('subscription:cancelled', {
      channel: ADMIN_ROOM,
      timestamp: new Date().toISOString(),
    });
  }

  emitNewReport(payload: any) {
    this.server.to(ADMIN_ROOM).emit('new-report', this.serializeNewReport(payload));
  }
  emitReportUpdated(payload: any) {
    this.server.to(ADMIN_ROOM).emit('report-updated', this.serializeReportUpdated(payload));
  }
  emitReportsBulkUpdated(payload: any) {
    this.server.to(ADMIN_ROOM).emit('reports-bulk-updated', this.serializeBulkUpdated(payload));
  }

  private serializeNewReport(payload: any) {
    return {
      id: payload?.id,
      confessionId: payload?.confessionId ?? payload?.confession_id,
      commentId: payload?.commentId ?? payload?.comment_id ?? null,
      reason: payload?.reason,
      status: payload?.status,
      createdAt: payload?.createdAt ?? payload?.created_at,
    };
  }

  private serializeReportUpdated(payload: any) {
    return {
      id: payload?.id,
      status: payload?.status,
      moderatorId: payload?.moderatorId ?? payload?.moderator_id,
      resolvedAt: payload?.resolvedAt ?? payload?.resolved_at,
      updatedAt: payload?.updatedAt ?? payload?.updated_at,
    };
  }

  private serializeBulkUpdated(payload: any) {
    return {
      reportIds: Array.isArray(payload?.reportIds)
        ? payload.reportIds
        : Array.isArray(payload?.ids)
          ? payload.ids
          : [],
      status: payload?.status,
      moderatorId: payload?.moderatorId ?? payload?.moderator_id,
      updatedAt: payload?.updatedAt ?? payload?.updated_at,
    };
  }
}
