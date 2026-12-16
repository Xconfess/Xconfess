/**
 * Issue #2556: preference changes made after a notification job was queued.
 *
 * Policy under test (see docs/notification-preference-queued-jobs.md):
 *  - The user's preference *at delivery time* wins. Every attempt — first
 *    pickup, BullMQ retries and DLQ replays — re-reads it before sending.
 *  - Critical security notices (`SECURITY_NOTIFICATION_TYPES`) are delivered
 *    regardless of preferences, and are explicitly counted as a bypass.
 *  - A failed preference lookup keeps the job retryable: it neither drops
 *    the notification nor delivers against an unreadable preference.
 *
 * These tests wire the real NotificationService gate into the real
 * NotificationProcessor, with in-memory repositories and a small driver
 * that mimics BullMQ's attempt/retry/DLQ lifecycle.
 */
import { Job, Queue, UnrecoverableError } from 'bullmq';
import {
  NotificationService,
  SECURITY_ALERT_NOTIFICATION_TYPE,
} from './services/notification.service';
import {
  NOTIFICATION_QUEUE,
  NotificationJobData,
  NotificationProcessor,
} from './processors/notification.processor';
import { NotificationType } from './entities/notification.entity';
import { NotificationPreference } from './entities/notification-preference.entity';
import { AppLogger } from '../logger/logger.service';
import { EmailNotificationService } from './services/email-notification.service';

const USER_ID = '42';
const SECRET_BODY = 'confession-adjacent private message body';

class InMemoryPreferenceRepository {
  rows = new Map<string, NotificationPreference>();
  failNextReads = 0;

  findOne = jest.fn(async ({ where }: { where: { userId: string } }) => {
    if (this.failNextReads > 0) {
      this.failNextReads -= 1;
      const error = new Error(
        `connection terminated while reading ${SECRET_BODY}`,
      );
      error.name = 'QueryFailedError';
      throw error;
    }
    const row = this.rows.get(where.userId);
    return row ? ({ ...row } as NotificationPreference) : null;
  });

  create = jest.fn((partial: Partial<NotificationPreference>) => ({
    enableInAppNotifications: true,
    inAppNewMessage: true,
    inAppMessageBatch: true,
    enableEmailNotifications: true,
    emailNewMessage: true,
    emailMessageBatch: true,
    emailAddress: null,
    enableQuietHours: false,
    ...partial,
  }));

  save = jest.fn(async (row: NotificationPreference) => {
    this.rows.set(row.userId, { ...row });
    return row;
  });

  set(update: Partial<NotificationPreference>) {
    const current =
      this.rows.get(USER_ID) ??
      (this.create({ userId: USER_ID }) as NotificationPreference);
    this.rows.set(USER_ID, { ...current, ...update } as NotificationPreference);
  }
}

describe('Notification preference changes vs queued jobs (#2556)', () => {
  let preferences: InMemoryPreferenceRepository;
  let sendEmail: jest.Mock;
  let dlqAdd: jest.Mock;
  let appLogger: {
    incrementCounter: jest.Mock;
    observeTimer: jest.Mock;
    warn: jest.Mock;
  };
  let processor: NotificationProcessor;
  let service: NotificationService;
  let logged: string[];

  const counter = (name: string) =>
    appLogger.incrementCounter.mock.calls.filter(([metric]) => metric === name);

  /** Drives one queued job through BullMQ-style attempts until it settles. */
  async function runJob(
    data: Partial<NotificationJobData>,
    hooks: { beforeAttempt?: (attempt: number) => void } = {},
    attempts = 3,
  ): Promise<'completed' | 'failed'> {
    const job = {
      id: 'job-1',
      name: 'send-notification',
      attemptsMade: 0,
      opts: { attempts },
      data: {
        userId: USER_ID,
        type: NotificationType.NEW_MESSAGE,
        title: 'New message',
        message: SECRET_BODY,
        ...data,
      },
    } as unknown as Job<NotificationJobData>;

    while (job.attemptsMade < attempts) {
      hooks.beforeAttempt?.(job.attemptsMade + 1);
      try {
        await processor.process(job);
        return 'completed';
      } catch (err) {
        job.attemptsMade += 1;
        await processor.onFailed(job, err as Error);
        if (err instanceof UnrecoverableError) return 'failed';
      }
    }
    return 'failed';
  }

  beforeEach(() => {
    logged = [];
    preferences = new InMemoryPreferenceRepository();
    preferences.set({ emailAddress: 'someone@example.test' });

    sendEmail = jest.fn().mockResolvedValue(undefined);
    dlqAdd = jest.fn().mockResolvedValue(undefined);
    appLogger = {
      incrementCounter: jest.fn(),
      observeTimer: jest.fn(),
      warn: jest.fn(),
    };

    const userRepository = { findOne: jest.fn().mockResolvedValue(null) };
    service = new NotificationService(
      {} as any,
      preferences as any,
      userRepository as any,
      {} as any,
      appLogger as unknown as AppLogger,
      { get: jest.fn() } as any,
      { getRequestId: jest.fn() } as any,
    );

    processor = new NotificationProcessor(
      { sendEmail } as unknown as EmailNotificationService,
      { add: dlqAdd } as unknown as Queue<NotificationJobData>,
      { client: Promise.resolve({}) } as unknown as Queue<NotificationJobData>,
      appLogger as unknown as AppLogger,
      service,
    );

    const capture = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    };
    jest.spyOn((processor as any).logger, 'log').mockImplementation(capture);
    jest.spyOn((processor as any).logger, 'warn').mockImplementation(capture);
    jest.spyOn((processor as any).logger, 'error').mockImplementation(capture);
  });

  it('skips a queued job when email is disabled before pickup', async () => {
    preferences.set({ enableEmailNotifications: false });

    await expect(runJob({})).resolves.toBe('completed');

    expect(sendEmail).not.toHaveBeenCalled();
    expect(counter('notification_delivery_skipped_total')).toHaveLength(1);
  });

  it('skips a queued job when only that notification type is disabled before pickup', async () => {
    preferences.set({ emailNewMessage: false });

    await runJob({ type: NotificationType.NEW_MESSAGE });

    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('delivers a queued job when the user re-enabled email before pickup', async () => {
    preferences.set({ enableEmailNotifications: false });
    preferences.set({ enableEmailNotifications: true });

    await runJob({});

    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('a retried job re-checks the preference and stops once it is disabled', async () => {
    sendEmail.mockRejectedValueOnce(
      Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
    );

    const outcome = await runJob(
      {},
      {
        beforeAttempt: (attempt) => {
          if (attempt === 2)
            preferences.set({ enableEmailNotifications: false });
        },
      },
    );

    expect(outcome).toBe('completed');
    expect(sendEmail).toHaveBeenCalledTimes(1); // only the failed first attempt
    expect(counter('notification_queue_retry_total')).toHaveLength(1);
    expect(counter('notification_delivery_skipped_total')).toHaveLength(1);
    expect(dlqAdd).not.toHaveBeenCalled();
  });

  it('a retried job is delivered when the preference is re-enabled between attempts', async () => {
    preferences.set({ enableEmailNotifications: false });

    // First attempt is skipped as "completed"; a fresh job queued later after
    // re-enabling is delivered. Preferences are read per attempt, not cached.
    await runJob({});
    preferences.set({ enableEmailNotifications: true });
    await runJob({});

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(preferences.findOne).toHaveBeenCalledTimes(2);
  });

  it('a failed preference lookup keeps the job retryable and never delivers blindly', async () => {
    preferences.failNextReads = 1;

    const outcome = await runJob({});

    expect(outcome).toBe('completed');
    expect(sendEmail).toHaveBeenCalledTimes(1); // delivered on the retry
    expect(counter('notification_preference_check_failed_total')).toHaveLength(
      1,
    );
    expect(counter('notification_queue_retry_total')).toHaveLength(1);
  });

  it('a lookup failure on the retry after a preference change still honours the change', async () => {
    preferences.failNextReads = 1;

    await runJob(
      {},
      {
        beforeAttempt: (attempt) => {
          if (attempt === 2)
            preferences.set({ enableEmailNotifications: false });
        },
      },
    );

    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('a persistently failing preference lookup ends in the DLQ, not a silent drop', async () => {
    preferences.failNextReads = 10;

    const outcome = await runJob({}, {}, 3);

    expect(outcome).toBe('failed');
    expect(sendEmail).not.toHaveBeenCalled();
    expect(dlqAdd).toHaveBeenCalledTimes(1);
    const [, dlqData] = dlqAdd.mock.calls[0];
    expect(dlqData._meta.lastError).toBe('DELIVERY_FAILED');
  });

  it('a DLQ replay honours the preference at replay time', async () => {
    preferences.set({ enableEmailNotifications: false });

    await runJob({
      _meta: {
        originalJobId: 'job-0',
        failedAt: '2026-12-01T00:00:00.000Z',
        attemptsMade: 5,
        lastError: 'ETIMEDOUT',
        replayCount: 1,
      },
    });

    expect(sendEmail).not.toHaveBeenCalled();
  });

  describe('critical security notices', () => {
    it('are delivered even when every preference is off', async () => {
      preferences.set({
        enableEmailNotifications: false,
        emailNewMessage: false,
        emailMessageBatch: false,
        enableQuietHours: true,
        quietHoursStart: '00:00:00',
        quietHoursEnd: '23:59:59',
      });

      await runJob({ type: SECURITY_ALERT_NOTIFICATION_TYPE });

      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(counter('notification_preference_bypassed_total')).toEqual([
        [
          'notification_preference_bypassed_total',
          1,
          {
            queue: NOTIFICATION_QUEUE,
            notificationType: SECURITY_ALERT_NOTIFICATION_TYPE,
            reason: 'critical_security_notice',
          },
        ],
      ]);
    });

    it('do not depend on the preference store being reachable', async () => {
      preferences.failNextReads = 10;

      await expect(
        runJob({ type: SECURITY_ALERT_NOTIFICATION_TYPE }),
      ).resolves.toBe('completed');
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(preferences.findOne).not.toHaveBeenCalled();
    });

    it('are retried on transient delivery errors and still bypass on retry', async () => {
      sendEmail.mockRejectedValueOnce(
        Object.assign(new Error('x'), { code: 'ECONNECTION' }),
      );
      preferences.set({ enableEmailNotifications: false });

      await runJob({ type: SECURITY_ALERT_NOTIFICATION_TYPE });

      expect(sendEmail).toHaveBeenCalledTimes(2);
    });

    it('shouldDispatch answers true for them on every channel', async () => {
      preferences.set({
        enableEmailNotifications: false,
        enableInAppNotifications: false,
      });
      await expect(
        service.shouldDispatch(
          USER_ID,
          SECURITY_ALERT_NOTIFICATION_TYPE,
          'email',
        ),
      ).resolves.toBe(true);
      await expect(
        service.shouldDispatch(
          USER_ID,
          SECURITY_ALERT_NOTIFICATION_TYPE,
          'inApp',
        ),
      ).resolves.toBe(true);
    });
  });

  it('the lenient shouldDeliverEmail helper still fails closed on lookup errors', async () => {
    preferences.failNextReads = 1;
    await expect(
      service.shouldDeliverEmail(USER_ID, NotificationType.NEW_MESSAGE),
    ).resolves.toBe(false);
  });

  it('the strict shouldDispatch gate surfaces lookup errors to the worker', async () => {
    preferences.failNextReads = 1;
    await expect(
      service.shouldDispatch(USER_ID, NotificationType.NEW_MESSAGE, 'email'),
    ).rejects.toThrow();
  });

  it('logs never contain the message body or raw database error text', async () => {
    preferences.failNextReads = 1;
    sendEmail.mockRejectedValueOnce(
      Object.assign(new Error(SECRET_BODY), { code: 'ETIMEDOUT' }),
    );

    await runJob({});

    const everything = JSON.stringify([
      logged,
      appLogger.incrementCounter.mock.calls,
      dlqAdd.mock.calls.map(([, d]) => d._meta),
    ]);
    expect(everything).not.toContain(SECRET_BODY);
    expect(everything).not.toContain('connection terminated');
  });
});
