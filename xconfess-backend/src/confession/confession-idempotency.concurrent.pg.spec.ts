/**
 * Concurrent confession submissions sharing an idempotency key, against a real
 * PostgreSQL schema built from the entities (Issue #2538).
 *
 * Drives the real ConfessionService + ConfessionIdempotencyService so both the
 * `confession_idempotency_records.idempotency_key` UNIQUE constraint (the
 * ledger) and `confessions.idempotency_key` UNIQUE constraint (the second line
 * of defence) are exercised under genuine parallel transactions. Only
 * collaborators outside the database (moderation, cache, tags, logger,
 * analytics) are stubbed.
 *
 * Runs when PG_INTEGRATION=true, or in CI when DB_HOST is set:
 *   PG_INTEGRATION=true DB_HOST=... DB_PORT=... DB_USERNAME=... \
 *   DB_PASSWORD=... DB_NAME=... npx jest confession-idempotency.concurrent.pg
 */
import { ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ConfessionService } from './confession.service';
import { ConfessionIdempotencyService } from './confession-idempotency.service';
import { AnonymousConfession } from './entities/confession.entity';
import { ConfessionIdempotencyRecord } from './entities/confession-idempotency-record.entity';
import { CreateConfessionDto } from './dto/create-confession.dto';
import {
  buildIdempotencyScope,
  computeScopedIdempotencyKey,
  IdempotencyScope,
} from './idempotency-scope';
import { ModerationStatus } from '../moderation/ai-moderation.service';
import { AnonymousUser } from '../user/entities/anonymous-user.entity';
import { encryptConfession } from '../utils/confession-encryption';
import {
  describePostgres,
  createReliabilityDatabase,
  destroyReliabilityDatabase,
} from '../../test/utils/reliability-postgres';

/** Synthetic 256-bit key; never a real secret. */
const AES_KEY = '3'.repeat(64);
const PARALLEL = 12;

/** Distinctive markers so any leak into logs/diagnostics is detectable. */
const MESSAGE_A = 'synthetic-confession-body-alpha-2538';
const MESSAGE_B = 'synthetic-confession-body-bravo-2538';

const SESSION_1 = buildIdempotencyScope({ user: { id: 9101 } });
const SESSION_2 = buildIdempotencyScope({ user: { id: 9102 } });

function pgCode(error: unknown): string | undefined {
  const e = error as { code?: string; driverError?: { code?: string } };
  return e?.code ?? e?.driverError?.code;
}

describePostgres(
  'confession idempotency under concurrency on PostgreSQL (#2538)',
  () => {
    let ds: DataSource;
    let service: ConfessionService;
    let moderation: { moderateContent: jest.Mock };
    let logger: Record<string, jest.Mock>;
    let analytics: { record: jest.Mock };
    let clientKeySeq = 0;

    /** Fresh client key per test; distinctive so leaks are detectable. */
    const newClientKey = () =>
      `client-idem-key-2538-${++clientKeySeq}-${Date.now()}`;

    const submit = (
      clientKey: string,
      message = MESSAGE_A,
      scope: IdempotencyScope = SESSION_1,
    ) =>
      service.create(
        { message, idempotencyKey: clientKey } as CreateConfessionDto,
        undefined,
        undefined,
        scope,
      );

    const confessions = () => ds.getRepository(AnonymousConfession);
    const records = () => ds.getRepository(ConfessionIdempotencyRecord);

    beforeAll(async () => {
      ds = await createReliabilityDatabase();

      moderation = { moderateContent: jest.fn() };
      logger = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        verbose: jest.fn(),
        logWithUser: jest.fn(),
      };
      analytics = { record: jest.fn() };

      const idempotency = new ConfessionIdempotencyService(
        ds.getRepository(ConfessionIdempotencyRecord),
        ds,
      );
      const config = {
        get: jest.fn((key: string, fallback?: unknown) =>
          key === 'app.confessionAesKey' ? AES_KEY : fallback,
        ),
      };

      service = new ConfessionService(
        {} as any, // confessionRepo – unused by create()
        {} as any, // viewCache
        moderation as any,
        { createLog: jest.fn().mockResolvedValue(undefined) } as any,
        { emit: jest.fn() } as any,
        {} as any, // anonymousUserService
        logger as any,
        {} as any, // encryptionService
        { processAnchorData: jest.fn() } as any,
        {} as any, // contractService
        {
          delPattern: jest.fn().mockResolvedValue(undefined),
          del: jest.fn().mockResolvedValue(undefined),
        } as any,
        { validateTags: jest.fn().mockResolvedValue([]) } as any,
        config as any,
        {} as any, // anomalyDetection
        idempotency,
        ds,
        analytics as any,
      );
    }, 30000);

    beforeEach(async () => {
      jest.clearAllMocks();
      moderation.moderateContent.mockResolvedValue({
        score: 0,
        flags: [],
        status: ModerationStatus.APPROVED,
        requiresReview: false,
        details: {},
      });
      analytics.record.mockResolvedValue(undefined);
      await ds.query(
        'TRUNCATE TABLE confession_idempotency_records, anonymous_confessions RESTART IDENTITY CASCADE',
      );
    });

    afterAll(() => destroyReliabilityDatabase(ds));

    it('creates exactly one confession when parallel requests share a key and payload', async () => {
      const key = newClientKey();

      const results = await Promise.all(
        Array.from({ length: PARALLEL }, () => submit(key)),
      );

      const ids = new Set(results.map((r) => r!.id));
      expect(ids.size).toBe(1);
      expect(await confessions().count()).toBe(1);

      // Every caller, creator or replayer, sees the canonical plaintext.
      for (const r of results) expect(r!.message).toBe(MESSAGE_A);

      // Ledger: one completed row keyed by the scoped hash, never the raw key.
      const rows = await records().find();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        idempotencyKey: computeScopedIdempotencyKey(key, SESSION_1),
        status: 'completed',
        responseStatus: 201,
        confessionId: [...ids][0],
      });

      // The confession row carries the same scoped key (DB-level constraint).
      const [stored] = await confessions().find();
      expect(stored.idempotencyKey).toBe(rows[0].idempotencyKey);
      expect(stored.message).not.toContain(MESSAGE_A);

      // Side effects run once, for the creator only.
      expect(moderation.moderateContent).toHaveBeenCalledTimes(1);
      expect(analytics.record).toHaveBeenCalledTimes(1);
    });

    it('keeps returning the canonical result on later retries', async () => {
      const key = newClientKey();
      const [first] = await Promise.all([submit(key), submit(key)]);

      const retries = await Promise.all(
        Array.from({ length: PARALLEL }, () => submit(key)),
      );

      for (const r of retries) {
        expect(r!.id).toBe(first!.id);
        expect(r!.message).toBe(MESSAGE_A);
      }
      expect(await confessions().count()).toBe(1);
      expect(moderation.moderateContent).toHaveBeenCalledTimes(1);
    });

    it('rejects reuse of a committed key with a different payload', async () => {
      const key = newClientKey();
      await submit(key, MESSAGE_A);

      const attempts = await Promise.allSettled(
        Array.from({ length: PARALLEL }, () => submit(key, MESSAGE_B)),
      );

      for (const a of attempts) {
        expect(a.status).toBe('rejected');
        expect((a as PromiseRejectedResult).reason).toBeInstanceOf(
          ConflictException,
        );
      }
      expect(await confessions().count()).toBe(1);
      const [record] = await records().find();
      expect(record.status).toBe('completed');
    });

    it('lets one payload win a race on the same key and rejects the other with 409', async () => {
      const key = newClientKey();

      const settled = await Promise.allSettled(
        Array.from({ length: PARALLEL * 2 }, (_, i) =>
          submit(key, i % 2 === 0 ? MESSAGE_A : MESSAGE_B),
        ),
      );

      expect(await confessions().count()).toBe(1);

      const fulfilled = settled.filter(
        (s): s is PromiseFulfilledResult<AnonymousConfession> =>
          s.status === 'fulfilled',
      );
      const rejected = settled.filter(
        (s): s is PromiseRejectedResult => s.status === 'rejected',
      );

      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      const winner = fulfilled[0].value;
      for (const f of fulfilled) {
        expect(f.value.id).toBe(winner.id);
        expect(f.value.message).toBe(winner.message);
      }
      // The losing payload never succeeds; every rejection is a 409.
      const losingMessage =
        winner.message === MESSAGE_A ? MESSAGE_B : MESSAGE_A;
      expect(fulfilled.map((f) => f.value.message)).not.toContain(
        losingMessage,
      );
      expect(rejected.length).toBeGreaterThanOrEqual(PARALLEL);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(ConflictException);
      }
    });

    it('lets exactly one parallel retry take over after a failed attempt', async () => {
      const key = newClientKey();
      moderation.moderateContent.mockRejectedValueOnce(
        new Error('synthetic moderation outage'),
      );

      await expect(submit(key)).rejects.toThrow('synthetic moderation outage');
      expect(await confessions().count()).toBe(0);
      expect((await records().find())[0].status).toBe('failed');

      const retries = await Promise.all(
        Array.from({ length: PARALLEL }, () => submit(key)),
      );

      expect(new Set(retries.map((r) => r!.id)).size).toBe(1);
      expect(await confessions().count()).toBe(1);
      const rows = await records().find();
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('completed');
      // One failed attempt + one successful claimant.
      expect(moderation.moderateContent).toHaveBeenCalledTimes(2);
    });

    it('scopes the same client key per session under concurrency', async () => {
      const key = newClientKey();

      const results = await Promise.all(
        Array.from({ length: PARALLEL }, (_, i) =>
          submit(key, MESSAGE_A, i % 2 === 0 ? SESSION_1 : SESSION_2),
        ),
      );

      expect(new Set(results.map((r) => r!.id)).size).toBe(2);
      expect(await confessions().count()).toBe(2);
      expect(await records().count()).toBe(2);
      // Each session's creation is recorded; neither event dedupes the other.
      expect(analytics.record).toHaveBeenCalledTimes(2);
    });

    describe('database constraints', () => {
      const insertConfession = async (idempotencyKey: string) => {
        const anonymousUser = await ds.getRepository(AnonymousUser).save({});
        return confessions().save(
          confessions().create({
            message: encryptConfession(MESSAGE_A, AES_KEY),
            anonymousUser,
            idempotencyKey,
          }),
        );
      };

      it('admits only one ledger row per scoped key among parallel inserts', async () => {
        const scopedKey = computeScopedIdempotencyKey(
          newClientKey(),
          SESSION_1,
        );

        const settled = await Promise.allSettled(
          Array.from({ length: PARALLEL }, () =>
            records().insert({
              idempotencyKey: scopedKey,
              payloadHash: 'a'.repeat(64),
              status: 'processing',
            }),
          ),
        );

        expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
        for (const s of settled.filter((x) => x.status === 'rejected')) {
          expect(pgCode((s as PromiseRejectedResult).reason)).toBe('23505');
        }
        expect(await records().count()).toBe(1);
      });

      it('admits only one confession per scoped key among parallel inserts', async () => {
        const scopedKey = computeScopedIdempotencyKey(
          newClientKey(),
          SESSION_1,
        );

        const settled = await Promise.allSettled(
          Array.from({ length: PARALLEL }, () => insertConfession(scopedKey)),
        );

        expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
        for (const s of settled.filter((x) => x.status === 'rejected')) {
          expect(pgCode((s as PromiseRejectedResult).reason)).toBe('23505');
        }
        expect(await confessions().count()).toBe(1);
      });

      it('still blocks a duplicate confession if the ledger row is lost', async () => {
        const key = newClientKey();
        const original = await submit(key);

        // Simulate TTL cleanup / manual deletion of the ledger row.
        await records().clear();

        const error = await submit(key).then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(pgCode(error)).toBe('23505');
        expect(await confessions().count()).toBe(1);
        expect((await confessions().find())[0].id).toBe(original!.id);
        // The orphaned attempt is released so the key is not wedged.
        expect((await records().find())[0].status).toBe('failed');
      });
    });

    it('keeps confession text and client keys out of logs, analytics and the ledger', async () => {
      const key = newClientKey();
      await Promise.allSettled([
        ...Array.from({ length: PARALLEL }, () => submit(key, MESSAGE_A)),
        ...Array.from({ length: PARALLEL }, () => submit(key, MESSAGE_B)),
      ]);

      const diagnostics = JSON.stringify([
        ...Object.values(logger).map((fn) => fn.mock.calls),
        analytics.record.mock.calls,
      ]);
      const ledger = JSON.stringify(
        await ds.query('SELECT * FROM confession_idempotency_records'),
      );

      for (const sink of [diagnostics, ledger]) {
        expect(sink).not.toContain(MESSAGE_A);
        expect(sink).not.toContain(MESSAGE_B);
        expect(sink).not.toContain(key);
      }
    });
  },
);
