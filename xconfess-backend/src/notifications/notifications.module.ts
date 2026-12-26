import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { Notification } from './entities/notification.entity';
import { NotificationPreference } from './entities/notification-preference.entity';
import { NotificationService } from './services/notification.service';
import { EmailNotificationService } from './services/email-notification.service';
import { NotificationController } from './notifications.controller';
import {
  NotificationProcessor,
  NOTIFICATION_QUEUE,
  NOTIFICATION_DLQ,
  NOTIFICATION_JOB_OPTIONS,
} from './processors/notification.processor';
import { NotificationGateway } from './gateways/notification.gateway';
import { SessionRevocationService } from '../auth/session-revocation.service';
import { DlqAdminController } from './dlq-admin.controller';
import { WebSocketLogger } from '../websocket/websocket.logger';
import { WsConnectionLimiter } from '../websocket/ws-connection-limiter.service';
import { OutboxDispatcherService } from './services/outbox-dispatcher.service';
import { createJwtModuleSecretProvider } from '../auth/jwt-secret-rotation';
import { RecipientResolver } from './services/recipient-resolver.service';
import { JobManagementService } from './services/job-management.service';
import { OutboxEvent } from '../common/entities/outbox-event.entity';
import { User } from '../user/entities/user.entity';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { LoggerModule } from '../logger/logger.module';
import { EmailModule } from '../email/email.module';
import { NotificationsQueueRegistrar } from './queue-registrar';

const jobsEnabled = process.env.ENABLE_BACKGROUND_JOBS === 'true';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Notification,
      NotificationPreference,
      OutboxEvent,
      User,
    ]),
    BullModule.registerQueue({
      name: NOTIFICATION_QUEUE,
      defaultJobOptions: NOTIFICATION_JOB_OPTIONS,
    }),
    BullModule.registerQueue({
      name: NOTIFICATION_DLQ,
      defaultJobOptions: {
        removeOnComplete: false,
        removeOnFail: false,
      },
    }),
    ConfigModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get('JWT_SECRET'),
        secretOrKeyProvider: createJwtModuleSecretProvider(configService),
        signOptions: { expiresIn: '1d' },
      }),
    }),
    AuditLogModule,
    LoggerModule,
    EmailModule,
  ],
  controllers: [NotificationController, DlqAdminController],
  providers: [
    NotificationService,
    EmailNotificationService,
    ...(jobsEnabled ? [NotificationProcessor] : []),
    NotificationGateway,
    // Lets the gateway reject revoked sessions at handshake and re-check
    // them at delivery time (#2529). Stateless; backed by the global cache.
    SessionRevocationService,
    WebSocketLogger,
    WsConnectionLimiter,
    OutboxDispatcherService,
    RecipientResolver,
    JobManagementService,
    NotificationsQueueRegistrar,
  ],
  exports: [NotificationService, RecipientResolver, JobManagementService],
})
export class NotificationsModule {}
