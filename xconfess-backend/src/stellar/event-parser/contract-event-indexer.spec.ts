import {
  advanceCheckpoint,
  indexEventBatch,
  toSafeParseLogContext,
  type RawEventEnvelope,
} from './contract-event-indexer';
import { CONTRACT_EVENT_FIXTURES } from './contract-event-fixtures';
import {
  ContractEventParseError,
  EventParseErrorCode,
} from './contract-event-parser.types';

const validFixture = CONTRACT_EVENT_FIXTURES.find(
  (f) => f.eventName === 'ConfessionAnchoredEvent',
)!;

const SECRET_MARKER = 'SECRET_CONFESSION_TEXT_RAW_PAYLOAD_DO_NOT_LOG';

function envelope(
  ledger: number,
  raw: RawEventEnvelope['raw'],
  cursor?: string,
): RawEventEnvelope {
  return { ledger, cursor, raw };
}

describe('indexEventBatch — unknown/future event quarantine policy', () => {
  it('accepts registered events and advances the checkpoint', () => {
    const result = indexEventBatch([
      envelope(100, validFixture, '100-0001'),
    ]);

    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].event.eventName).toBe('ConfessionAnchoredEvent');
    expect(result.quarantined).toHaveLength(0);
    expect(result.nextCheckpoint).toEqual({ ledger: 100, cursor: '100-0001' });
  });

  it('quarantines an unknown future topic without dropping the checkpoint', () => {
    const result = indexEventBatch([
      envelope(101, { topic: 'future_topic_v3', eventVersion: 1, values: [SECRET_MARKER] }, '101-0001'),
    ]);

    expect(result.accepted).toHaveLength(0);
    expect(result.quarantined).toEqual([
      expect.objectContaining({
        ledger: 101,
        cursor: '101-0001',
        reason: 'unknown_topic',
        code: EventParseErrorCode.UNKNOWN_TOPIC,
        retryable: false,
        topic: 'future_topic_v3',
      }),
    ]);
    expect(result.nextCheckpoint).toEqual({ ledger: 101, cursor: '101-0001' });
    expect(JSON.stringify(result)).not.toContain(SECRET_MARKER);
  });

  it('quarantines a future version as retryable and still advances', () => {
    const result = indexEventBatch([
      envelope(102, { topic: validFixture.topic, eventVersion: 99, values: [SECRET_MARKER] }),
    ]);

    expect(result.quarantined[0]).toMatchObject({
      reason: 'unsupported_version',
      retryable: true,
    });
    expect(result.nextCheckpoint?.ledger).toBe(102);
  });

  it('quarantines a malformed payload as terminal', () => {
    const result = indexEventBatch([
      envelope(103, { topic: validFixture.topic, eventVersion: 1, values: [SECRET_MARKER] }),
    ]);

    expect(result.quarantined[0]).toMatchObject({
      reason: 'malformed_payload',
      code: EventParseErrorCode.MALFORMED_PAYLOAD,
      retryable: false,
    });
    expect(result.nextCheckpoint?.ledger).toBe(103);
  });

  it('advances past an unknown event without losing later valid events', () => {
    const result = indexEventBatch([
      envelope(200, { topic: 'unknown_future', eventVersion: 1, values: [SECRET_MARKER] }, '200-0001'),
      envelope(201, validFixture, '201-0001'),
      envelope(202, { topic: 'another_unknown', eventVersion: 1, values: [] }, '202-0001'),
    ]);

    expect(result.accepted).toHaveLength(1);
    expect(result.quarantined).toHaveLength(2);
    expect(result.nextCheckpoint).toEqual({ ledger: 202, cursor: '202-0001' });
  });

  it('never logs raw payload values', () => {
    const logger = { debug: jest.fn() };

    indexEventBatch(
      [
        envelope(300, { topic: 'unknown_future', eventVersion: 1, values: [SECRET_MARKER] }),
        envelope(301, { topic: validFixture.topic, eventVersion: 1, values: [SECRET_MARKER, SECRET_MARKER] }),
      ],
      { logger },
    );

    expect(logger.debug).toHaveBeenCalledTimes(2);
    const serialized = JSON.stringify(logger.debug.mock.calls);
    expect(serialized).not.toContain(SECRET_MARKER);
    for (const [, context] of logger.debug.mock.calls) {
      expect(Object.keys(context as Record<string, unknown>)).not.toContain('values');
    }
  });

  it('rejects unsafe ledger values instead of advancing the checkpoint', () => {
    expect(() => indexEventBatch([envelope(-1, validFixture)])).toThrow(/ledger/i);
    expect(() => indexEventBatch([envelope(1.5, validFixture)])).toThrow(/ledger/i);
  });
});

describe('advanceCheckpoint — monotonic advancement', () => {
  it('moves forward to a newer ledger', () => {
    expect(advanceCheckpoint({ ledger: 10, cursor: 'a' }, { ledger: 11, cursor: 'b' })).toEqual({
      ledger: 11,
      cursor: 'b',
    });
  });

  it('never moves backwards', () => {
    expect(advanceCheckpoint({ ledger: 10, cursor: 'a' }, { ledger: 9, cursor: 'z' })).toEqual({
      ledger: 10,
      cursor: 'a',
    });
  });

  it('refines a cursor at the same ledger without rewinding', () => {
    expect(advanceCheckpoint({ ledger: 10, cursor: 'a' }, { ledger: 10, cursor: 'b' })).toEqual({
      ledger: 10,
      cursor: 'b',
    });
    expect(advanceCheckpoint(null, null)).toBeNull();
  });
});

describe('toSafeParseLogContext — payload-free diagnostics', () => {
  it('exposes codes/counts only', () => {
    const error = new ContractEventParseError(
      EventParseErrorCode.UNKNOWN_TOPIC,
      'topic secret_topic values SECRET',
      false,
      { topic: 'secret_topic' },
    );
    const context = toSafeParseLogContext(error);

    expect(context).toEqual({
      code: EventParseErrorCode.UNKNOWN_TOPIC,
      topic: 'secret_topic',
      eventVersion: undefined,
      retryable: false,
      receivedFieldCount: undefined,
    });
    expect(JSON.stringify(context)).not.toContain('SECRET');
  });
});
