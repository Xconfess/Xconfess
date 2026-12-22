import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, Optional, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { WsJwtGuard } from '../../auth/guards/ws-jwt.guard';
import { SessionRevocationService } from '../../auth/session-revocation.service';
import { isWsSessionRevoked } from '../../auth/ws-session-revocation';
import { NotificationService } from '../services/notification.service';
import { WebSocketLogger } from '../../websocket/websocket.logger';
import {
  WS_CONNECTION_REJECTED_EVENT,
  WsConnectionLimiter,
} from '../../websocket/ws-connection-limiter.service';
import { OperationalMetricsService } from '../../observability/operational-metrics.service';
import {
  BoundedFanoutQueue,
  DEFAULT_FANOUT_CONCURRENCY,
  DEFAULT_FANOUT_MAX_QUEUE,
} from '../services/notification-fanout-queue';
import { WsSubscriptionLimiter } from '../../websocket/ws-subscription-limiter';
import { WsBackpressurePolicy } from '../../websocket/ws-backpressure-policy';
import {
  rejectInvalidWsPayload,
  validateWsPayload,
} from '../../websocket/ws-payload-schema';

/** Channel prefix for per-user private rooms */
const USER_ROOM_PREFIX = 'user:';

@WebSocketGateway({
  namespace: '/notifications',
  transports: ['websocket', 'polling'],
})
@UseGuards(WsJwtGuard)
export class NotificationGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(NotificationGateway.name);
  private userSockets = new Map<string, Set<string>>(); // userId -> Set of socket IDs
  private readonly fanoutQueue: BoundedFanoutQueue;
  private readonly subscriptionLimiter = new WsSubscriptionLimiter();
  private readonly backpressure = new WsBackpressurePolicy();

  constructor(
    private notificationService: NotificationService,
    private configService: ConfigService,
    private readonly jwtService: JwtService,
    private readonly wsLogger: WebSocketLogger,
    @Optional() private readonly connectionLimiter?: WsConnectionLimiter,
    @Optional() private readonly operationalMetrics?: OperationalMetricsService,
    @Optional() private readonly sessionRevocationService?: SessionRevocationService,
  ) {
    this.fanoutQueue = new BoundedFanoutQueue({
      concurrency: this.readPositiveInt(
        'NOTIFICATION_FANOUT_CONCURRENCY',
        DEFAULT_FANOUT_CONCURRENCY,
      ),
      maxQueued: this.readPositiveInt(
        'NOTIFICATION_FANOUT_MAX_QUEUE',
        DEFAULT_FANOUT_MAX_QUEUE,
      ),
      metrics: this.operationalMetrics,
    });
  }

  private readPositiveInt(key: string, fallback: number): number {
    const raw = this.configService.get<number | string>(key, fallback);
    const value = typeof raw === 'string' ? Number(raw) : raw;
    return typeof value === 'number' && Number.isInteger(value) && value > 0
      ? value
      : fallback;
  }

  afterInit(server: Server) {
    const frontendUrl =
      this.configService.get<string>('FRONTEND_URL') ||
      this.configService.get<string>('app.frontendUrl') ||
      'http://localhost:3000';
    if (server.engine?.opts) {
      server.engine.opts.cors = {
        origin: frontendUrl,
        credentials: true,
      };
    } else {
      this.logger.warn(
        'Socket.IO engine options are unavailable; using gateway CORS defaults',
      );
    }
    if (typeof server.use === 'function') {
      server.use(async (socket, next) => {
        try {
          const token = this.extractHandshakeToken(socket);
          if (!token) {
            return next(new Error('Authentication failed'));
          }

          const payload: any = await this.jwtService.verifyAsync(token);
          if (!payload?.sub) {
            return next(new Error('Authentication failed'));
          }
          if (await isWsSessionRevoked(this.sessionRevocationService, payload)) {
            return next(new Error('Authentication failed'));
          }

          socket.data = socket.data || {};
          socket.data.userId = String(payload.sub);
          socket.data.username = payload.username;
          // Remember when this socket's session was issued so delivery can
          // re-check it against later revocations (#2529).
          socket.data.sessionIssuedAt =
            typeof payload.iat === 'number' ? payload.iat : undefined;
          return next();
        } catch {
          return next(new Error('Authentication failed'));
        }
      });
    }
    this.logger.log('Notification Gateway initialized');
  }

  private extractHandshakeToken(socket: Socket): string | null {
    const auth = socket.handshake?.auth as any;
    if (auth && typeof auth.token === 'string' && auth.token.trim()) {
      return auth.token.trim();
    }

    const authHeader = socket.handshake?.headers?.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice('Bearer '.length).trim();
    }

    return null;
  }

  // ─── Connection lifecycle ─────────────────────────────────────────────────

  handleConnection(client: Socket) {
    const userId = client.data.userId;

    if (!userId) {
      this.wsLogger.logSubscriptionRejected({
        socketId: client.id,
        channel: `${USER_ROOM_PREFIX}<unknown>`,
        reason:
          'No authenticated userId on socket — WsJwtGuard may have been bypassed',
      });
      client.disconnect();
      return;
    }

    // Admission control: bound total and per-user connections before any
    // per-socket state (rooms, sync queries) is allocated.
    const admission = this.connectionLimiter?.admit(client.id, String(userId));
    if (admission && !admission.admitted) {
      this.wsLogger.logSubscriptionRejected({
        socketId: client.id,
        userId: String(userId),
        channel: `${USER_ROOM_PREFIX}${userId}`,
        reason: `Connection limit reached (${admission.payload.scope})`,
      });
      client.emit(WS_CONNECTION_REJECTED_EVENT, admission.payload);
      client.disconnect(true);
      return;
    }

    // Add socket to user's socket set
    if (!this.userSockets.has(userId)) {
      this.userSockets.set(userId, new Set());
    }
    const sockets = this.userSockets.get(userId);
    if (sockets) {
      sockets.add(client.id);
    }

    this.logger.log(`Client connected: ${client.id} (User: ${userId})`);

    // Join the user-specific room — scoped fanout enforced here
    const userRoom = `${USER_ROOM_PREFIX}${userId}`;
    client.join(userRoom);

    this.wsLogger.logSubscriptionGranted({
      socketId: client.id,
      userId,
      channel: userRoom,
    });

    void this.emitUnreadSync(client, userId);
  }

  handleDisconnect(client: Socket) {
    const userId = client.data.userId;
    this.subscriptionLimiter.release(client.id);

    // No-op for sockets that were rejected and never held a slot.
    this.connectionLimiter?.release(client.id);

    if (userId && this.userSockets.has(userId)) {
      const sockets = this.userSockets.get(userId);
      if (sockets) {
        sockets.delete(client.id);

        if (sockets.size === 0) {
          this.userSockets.delete(userId);
        }
      }
    }

    this.logger.log(`Client disconnected: ${client.id}`);
  }

  // ─── Subscription handlers ────────────────────────────────────────────────

  /**
   * Explicit channel-subscription handler.
   *
   * Clients call this after connecting to confirm they want to receive
   * events for a specific user room. The handler enforces that the
   * requested userId matches the authenticated socket owner, preventing
   * any client from subscribing to another user's private channel.
   */
  @SubscribeMessage('subscribe:user-notifications')
  handleSubscribeUserNotifications(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: unknown,
  ) {
    const limit = this.subscriptionLimiter.allow(client.id);
    if (!limit.allowed) {
      client.emit('subscription:rejected', limit.payload);
      return;
    }
    const result = validateWsPayload('subscribe:user-notifications', data);
    if (!result.ok) {
      rejectInvalidWsPayload(
        client,
        this.logger,
        'subscribe:user-notifications',
        result,
      );
      return;
    }
    const authenticatedUserId = String(client.data.userId);
    const requestedUserId = result.value.userId ?? null;

    // If the client specifies a userId, it must match their own
    if (requestedUserId && requestedUserId !== authenticatedUserId) {
      this.wsLogger.logSubscriptionRejected({
        socketId: client.id,
        userId: authenticatedUserId,
        channel: `${USER_ROOM_PREFIX}${requestedUserId}`,
        reason: `Ownership violation — authenticated as '${authenticatedUserId}', attempted to subscribe to '${requestedUserId}'`,
      });
      client.emit('subscription:rejected', {
        channel: `${USER_ROOM_PREFIX}${requestedUserId}`,
        reason: 'You can only subscribe to your own notification channel',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const userRoom = `${USER_ROOM_PREFIX}${authenticatedUserId}`;

    // Ensure the socket is in its own room (idempotent — socket.io handles duplicates)
    client.join(userRoom);

    this.wsLogger.logSubscriptionGranted({
      socketId: client.id,
      userId: authenticatedUserId,
      channel: userRoom,
    });

    client.emit('subscription:confirmed', {
      channel: userRoom,
      timestamp: new Date().toISOString(),
    });

    void this.emitUnreadSync(client, authenticatedUserId);
  }

  @SubscribeMessage('join-notifications')
  handleLegacyJoinNotifications(
    @ConnectedSocket() client: Socket,
    @MessageBody() requestedUserId?: unknown,
  ) {
    // Legacy clients send the bare user id rather than an object.
    const result = validateWsPayload('join-notifications', requestedUserId);
    if (!result.ok) {
      rejectInvalidWsPayload(client, this.logger, 'join-notifications', result);
      return;
    }
    this.handleSubscribeUserNotifications(
      client,
      result.value.value ? { userId: result.value.value } : {},
    );
  }

  private async emitUnreadSync(client: Socket, userId: string) {
    try {
      const result = await this.notificationService.getUserNotifications(
        userId,
        { page: 1, limit: 20, unreadOnly: true },
      );
      this.backpressure.enqueue(
        { notifications: result.notifications, unreadCount: result.unreadCount },
        true,
      );
      client.emit('notifications:sync', {
        notifications: result.notifications,
        unreadCount: result.unreadCount,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      this.logger.error(
        `Failed to sync unread notification count for user ${userId}`,
        error,
      );
      client.emit('notifications:sync-failed', {
        message: 'Failed to sync unread notifications',
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Unsubscribe from the user-notifications channel.
   * The client leaves their private room but the WS connection stays open.
   */
  @SubscribeMessage('unsubscribe:user-notifications')
  async handleUnsubscribeUserNotifications(
    @ConnectedSocket() client: Socket,
    @MessageBody() data?: unknown,
  ) {
    const limit = this.subscriptionLimiter.allow(client.id);
    if (!limit.allowed) {
      client.emit('subscription:rejected', limit.payload);
      return;
    }
    const result = validateWsPayload('unsubscribe:user-notifications', data);
    if (!result.ok) {
      rejectInvalidWsPayload(
        client,
        this.logger,
        'unsubscribe:user-notifications',
        result,
      );
      return;
    }
    const userId = String(client.data.userId);
    const userRoom = `${USER_ROOM_PREFIX}${userId}`;
    await client.leave(userRoom);

    this.logger.log(`User ${userId} left ${userRoom} (${client.id})`);
    client.emit('subscription:cancelled', {
      channel: userRoom,
      timestamp: new Date().toISOString(),
    });
  }

  // ─── Existing message handlers ────────────────────────────────────────────

  @SubscribeMessage('mark-read')
  async handleMarkRead(client: Socket, payload: unknown) {
    const result = validateWsPayload('mark-read', payload);
    if (!result.ok) {
      rejectInvalidWsPayload(client, this.logger, 'mark-read', result);
      return;
    }
    const { notificationId } = result.value;
    const userId = client.data.userId;

    try {
      await this.notificationService.markAsRead(notificationId, userId);

      client.emit('notification-read', { notificationId });
    } catch (error) {
      this.logger.error(`Error marking notification as read:`, error);
      client.emit('error', { message: 'Failed to mark notification as read' });
    }
  }

  @SubscribeMessage('mark-all-read')
  async handleMarkAllRead(client: Socket, payload?: unknown) {
    const result = validateWsPayload('mark-all-read', payload);
    if (!result.ok) {
      rejectInvalidWsPayload(client, this.logger, 'mark-all-read', result);
      return;
    }
    const userId = client.data.userId;

    try {
      await this.notificationService.markAllAsRead(userId);

      client.emit('all-notifications-read', {});
    } catch (error) {
      this.logger.error(`Error marking all notifications as read:`, error);
      client.emit('error', {
        message: 'Failed to mark all notifications as read',
      });
    }
  }

  @SubscribeMessage('get-unread-count')
  async handleGetUnreadCount(client: Socket, payload?: unknown) {
    const result = validateWsPayload('get-unread-count', payload);
    if (!result.ok) {
      rejectInvalidWsPayload(client, this.logger, 'get-unread-count', result);
      return;
    }
    const userId = client.data.userId;

    try {
      const { unreadCount } =
        await this.notificationService.getUserNotifications(userId, {
          page: 1,
          limit: 1,
          unreadOnly: true,
        });

      client.emit('unread-count', { count: unreadCount });
    } catch (error) {
      this.logger.error(`Error getting unread count:`, error);
      client.emit('error', { message: 'Failed to get unread count' });
    }
  }

  // ─── Scoped fanout helpers ─────────────────────────────────────────────────
  // All emissions target `user:<userId>` rooms — never broadcast to the full
  // namespace, ensuring strict per-user isolation.

  /**
   * Bounded fanout: concurrent deliveries are capped and excess work waits in
   * a bounded FIFO queue (callers are held back once it is full) instead of
   * being dropped, so a burst cannot exhaust memory or the database pool.
   */
  sendNotificationToUser(userId: string, notification: any): Promise<void> {
    return this.fanoutQueue.run(() =>
      this.deliverNotificationToUser(userId, notification),
    );
  }

  /** Current fanout queue state, for diagnostics and tests. */
  getFanoutSnapshot() {
    return this.fanoutQueue.snapshot();
  }

  /**
   * Runs when the job leaves the fanout queue, not when it was enqueued, so
   * every authorization decision below reflects the state at send time
   * (#2529). A notification queued — or already in flight — before the
   * recipient's sessions were revoked, the account was deactivated, or a
   * socket stopped belonging to the recipient is not delivered to sockets
   * that are no longer authorised.
   */
  private async deliverNotificationToUser(userId: string, notification: any) {
    const recipientId = String(userId);

    const payloadOwner = notification?.userId;
    if (
      payloadOwner !== undefined &&
      payloadOwner !== null &&
      String(payloadOwner) !== recipientId
    ) {
      this.logger.warn(
        `Realtime notification suppressed for user ${recipientId} (payload recipient mismatch)`,
      );
      return;
    }

    const shouldDeliver = await this.notificationService.shouldDeliverRealtime(
      recipientId,
      notification?.type,
    );
    if (!shouldDeliver) {
      this.logger.log(
        `Realtime notification suppressed for user ${recipientId} (preference check)`,
      );
      return;
    }

    const recipientAuthorized =
      await this.notificationService.isRecipientAuthorized(recipientId);
    if (!recipientAuthorized) {
      this.logger.warn(
        `Realtime notification suppressed for user ${recipientId} (recipient no longer authorized)`,
      );
      return;
    }

    const { unreadCount } = await this.notificationService.getUserNotifications(
      recipientId,
      { page: 1, limit: 1, unreadOnly: true },
    );

    // Last authorization step: nothing is awaited between resolving the
    // authorised sockets and emitting to them.
    const socketIds = await this.resolveAuthorizedSocketIds(recipientId);
    if (socketIds.length === 0) {
      return;
    }

    const target = this.server.to(socketIds);
    const accepted = this.backpressure.enqueue(notification);
    if (accepted) {
      target.emit('new-notification', notification);
    }

    this.backpressure.enqueue({ count: unreadCount }, true);
    target.emit('unread-count', { count: unreadCount });
  }

  /**
   * Returns the ids of sockets in the recipient's private room that are still
   * authorised to receive it, evicting any that are not: sockets whose
   * authenticated owner differs from the room owner, and sockets whose
   * session was revoked after they connected.
   */
  private async resolveAuthorizedSocketIds(
    recipientId: string,
  ): Promise<string[]> {
    const userRoom = `${USER_ROOM_PREFIX}${recipientId}`;
    const sockets = await this.server.in(userRoom).fetchSockets();

    const verdicts = await Promise.all(
      sockets.map(async (socket) => {
        const owner = socket.data?.userId;
        if (owner === undefined || String(owner) !== recipientId) {
          return { socket, reason: 'recipient_mismatch' as const };
        }
        const revoked = await isWsSessionRevoked(
          this.sessionRevocationService,
          { sub: recipientId, iat: socket.data?.sessionIssuedAt },
        );
        return {
          socket,
          reason: revoked ? ('session_revoked' as const) : null,
        };
      }),
    );

    const authorized: string[] = [];
    for (const { socket, reason } of verdicts) {
      if (!reason) {
        authorized.push(socket.id);
        continue;
      }

      this.wsLogger.logSubscriptionRejected({
        socketId: socket.id,
        userId: recipientId,
        channel: userRoom,
        reason: `Delivery-time authorization failed (${reason})`,
      });
      socket.emit('subscription:revoked', {
        channel: userRoom,
        reason,
        timestamp: new Date().toISOString(),
      });
      socket.leave(userRoom);
      socket.disconnect(true);
    }

    return authorized;
  }

  getBackpressureSnapshot() {
    return this.backpressure.snapshot();
  }

  isUserOnline(userId: string): boolean {
    const sockets = this.userSockets.get(userId);
    return sockets !== undefined && sockets.size > 0;
  }
}
