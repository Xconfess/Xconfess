import { Logger, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { SanitizationMiddleware } from './middleware/sanitization.middleware';
import { RequestIdMiddleware } from './middleware/request-id.middleware'; // ADAPT: fix path if it lives elsewhere
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { getTypeOrmConfig } from './config/database.config';
import { createMigrationLockedDataSourceFactory } from './database/migration-lock';
import { envValidationSchema } from './config/env.validation';
import appConfig from './config/app.config';
import { UserModule } from './user/user.module';
import { AuthModule } from './auth/auth.module';
import { ConfessionModule } from './confession/confession.module';
import { ConfessionDraftModule } from './confession-draft/confession-draft.module';
import { SearchDiscoveryModule } from './search-discovery/search-discovery.module';
import { CommentModule } from './comment/comment.module';
import { ReactionModule } from './reaction/reaction.module';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import throttleConfig from './config/throttle.config';
import exportConfig from './config/export.config';
import commentConfig from './config/comment.config';
import attachmentConfig from './config/attachment.config';
import { HealthModule } from './health/health.module';
import { MessagesModule } from './messages/messages.module';
import { AdminModule } from './admin/admin.module';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ReportModule } from './report/report.module';
import { DataExportModule } from './data-export/data-export.module';
import { StellarModule } from './stellar/stellar.module';
import { CacheModule } from './cache/cache.module';
import { TippingModule } from './tipping/tipping.module';
import { WalletModule } from './wallet/wallet.module';
import { LoggerModule } from './logger/logger.module';
import { ScheduleModule } from '@nestjs/schedule';
import { EncryptionModule } from './encryption/encryption.module';
import { NotificationsModule } from './notifications/notifications.module';
import { DatabaseModule } from './database/database.module';
import { FeatureFlagsModule } from './feature-flags/feature-flags.module';
import { BookmarkModule } from './bookmark/bookmark.module';
import { KeyRotationModule } from './key-rotation/key-rotation.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AttachmentModule } from './attachment/attachment.module';
// âœ… Canonical queue stack: @nestjs/bullmq (BullMQ v4 + ioredis)
// The legacy @nestjs/bull import has been removed. All queues use BullMQ.
import { BullModule } from '@nestjs/bullmq';
import { StructuredLoggingInterceptor } from './common/logging/structured-logging.interceptor';
import { DeprecationHeadersInterceptor } from './common/interceptors/deprecation-headers.interceptor';
import { GracefulShutdownModule } from './common/graceful-shutdown.module';
import { ObservabilityModule } from './observability/observability.module';
import { HttpMetricsMiddleware } from './observability/http-metrics.middleware';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      load: [throttleConfig, appConfig, exportConfig, commentConfig, attachmentConfig],
      validationSchema: envValidationSchema,
      validationOptions: { abortEarly: false },
    }),
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        throttlers: [
          {
            ttl: config.get<number>('throttle.ttl') || 60_000,
            limit: config.get<number>('throttle.limit') || 60,
          },
          {
            name: 'strict',
            ttl: (config.get<number>('throttle.strictTtlSeconds') || 60) * 1000,
            limit: config.get<number>('throttle.strictLimit') || 5,
          },
          {
            // Issue #2121: abuse throttle on POST /confessions. See
            // confession.controller.ts and config/throttle.config.ts.
            name: 'confessionSubmit',
            ttl: config.get<number>('throttle.confessionSubmitTtlMs') || 60_000,
            limit: config.get<number>('throttle.confessionSubmitLimit') || 10,
          },
        ],
      }),
    }),
    /**
     * BullMQ global connection config.
     *
     * A single ioredis connection object is shared across all queues via
     * BullModule.forRootAsync().  Individual queue modules call
     * BullModule.registerQueue({ name: '...' }) â€” they do NOT pass their own
     * connection.
     *
     * Retry semantics (defaultJobOptions) are set here so every queue inherits
     * them consistently.  Override per-queue only when there is a documented
     * reason.
     */
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redisHost = config.get<string>('REDIS_HOST');
        const redisPort = config.get<number>('REDIS_PORT');
        const jobsEnabled =
          config.get<string>('ENABLE_BACKGROUND_JOBS') === 'true';

        if (jobsEnabled) {
          if (!redisHost || !redisPort) {
            throw new Error(
              'Misconfiguration: ENABLE_BACKGROUND_JOBS is true but ' +
                'REDIS_HOST or REDIS_PORT is missing from the environment.',
            );
          }
        } else {
          new Logger('Bootstrap').warn(
            'ENABLE_BACKGROUND_JOBS is not "true" â€” BullMQ workers are disabled. ' +
              'Queue producers will silently skip enqueue calls. Redis connectivity is not required.',
          );
        }

        return {
          connection: {
            host: redisHost || 'localhost',
            port: redisPort || 6379,
          },
          defaultJobOptions: {
            attempts: 3,
            backoff: {
              type: 'exponential',
              delay: 5_000, // 5 s â†’ 10 s â†’ 20 s
            },
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 500 },
          },
        };
      },
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: getTypeOrmConfig,
      // Runs TYPEORM_MIGRATIONS_RUN migrations under a PostgreSQL advisory
      // lock so instances booting together apply them once (#2539).
      dataSourceFactory: createMigrationLockedDataSourceFactory({
        timeoutMs: process.env.MIGRATION_LOCK_TIMEOUT_MS
          ? Number(process.env.MIGRATION_LOCK_TIMEOUT_MS)
          : undefined,
      }),
    }),
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    ObservabilityModule,
    HealthModule,
    AnalyticsModule,
    UserModule,
    AuthModule,
    ConfessionModule,
    ConfessionDraftModule,
    SearchDiscoveryModule,
    ReactionModule,
    CommentModule,
    MessagesModule,
    AdminModule,
    ReportModule,
    DataExportModule,
    NotificationsModule,
    StellarModule,
    TippingModule,
    WalletModule,
    LoggerModule,
    EncryptionModule,
    CacheModule,
    DatabaseModule,
FeatureFlagsModule,
    BookmarkModule,
    KeyRotationModule,
    AnalyticsModule,
    AttachmentModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: StructuredLoggingInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: DeprecationHeadersInterceptor,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // RequestIdMiddleware first so downstream handlers/loggers can read
    // req.requestId, and so it's set even if SanitizationMiddleware throws.
    // HttpMetricsMiddleware is first so latency covers the whole middleware
    // chain and it still records requests rejected later (401/403/404/429).
    consumer
      .apply(HttpMetricsMiddleware, RequestIdMiddleware, SanitizationMiddleware)
      .forRoutes('*');
  }
}
