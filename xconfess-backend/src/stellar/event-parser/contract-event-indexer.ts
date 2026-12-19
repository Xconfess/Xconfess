import { parseContractEvent } from './contract-event-parser';
import {
  ContractEventParseError,
  EventParseErrorCode,
  ParsedContractEvent,
  RawContractEvent,
} from './contract-event-parser.types';

/**
 * Safe handling of unknown / future contract event topics (issue #2575).
 *
 * Documented policy (mirrored in docs/contract-event-parser-compatibility.md):
 *
 *  1. The parser always fails closed. It never guesses a schema for an
 *     unregistered topic, an unknown event version, or an unexpected payload
 *     shape.
 *  2. Events that fail to parse are QUARANTINED, not persisted as domain
 *     events. Only non-sensitive metadata (error code, topic, version,
 *     field count) is retained for diagnostics. Raw field values, XDR,
 *     confession text, tokens and keys are never logged or stored here.
 *  3. The checkpoint still advances past quarantined events. A single
 *     future/malformed event must never stall the indexer or block every
 *     later event on the same stream.
 *  4. Retryable quarantines (a version newer than the registry knows) can be
 *     reprocessed after the parser is upgraded by replaying from a snapshot.
 *     Non-retryable quarantines are terminal until a schema is registered.
 *  5. Checkpoints only ever move forward (see advanceCheckpoint).
 */

export interface RawEventEnvelope {
  ledger: number;
  cursor?: string | null;
  raw: RawContractEvent;
}

export type QuarantineReason =
  | 'unknown_topic'
  | 'unsupported_version'
  | 'malformed_payload';

export interface AcceptedContractEvent {
  ledger: number;
  cursor: string | null;
  event: ParsedContractEvent;
}

export interface QuarantinedContractEvent {
  ledger: number;
  cursor: string | null;
  reason: QuarantineReason;
  code: EventParseErrorCode;
  retryable: boolean;
  topic: string;
}

export interface EventCheckpoint {
  ledger: number;
  cursor: string | null;
}

export interface EventBatchResult {
  accepted: AcceptedContractEvent[];
  quarantined: QuarantinedContractEvent[];
  /** Highest ledger in the batch, including quarantined events. */
  nextCheckpoint: EventCheckpoint | null;
}

export interface IndexerLogger {
  debug: (message: string, context?: Record<string, unknown>) => void;
}

export interface IndexEventBatchOptions {
  logger?: IndexerLogger;
}

/** Build a log-safe descriptor. `values` is deliberately never referenced. */
export function toSafeParseLogContext(
  error: ContractEventParseError,
): Record<string, unknown> {
  return {
    code: error.code,
    topic: error.context.topic,
    eventVersion: error.context.eventVersion,
    retryable: error.retryable,
    receivedFieldCount: error.context.receivedFieldCount,
  };
}

function quarantineReason(code: EventParseErrorCode): QuarantineReason {
  switch (code) {
    case EventParseErrorCode.UNKNOWN_TOPIC:
      return 'unknown_topic';
    case EventParseErrorCode.UNSUPPORTED_VERSION:
      return 'unsupported_version';
    case EventParseErrorCode.MALFORMED_PAYLOAD:
      return 'malformed_payload';
  }
}

/**
 * Advance a checkpoint only when the candidate ledger is newer. Ties with a
 * cursor update are accepted so a resumed batch can refine `last_cursor`.
 */
export function advanceCheckpoint(
  current: EventCheckpoint | null,
  candidate: EventCheckpoint | null,
): EventCheckpoint | null {
  if (!candidate) return current;
  if (!current) return candidate;
  if (candidate.ledger > current.ledger) return candidate;
  if (
    candidate.ledger === current.ledger &&
    candidate.cursor &&
    candidate.cursor !== current.cursor
  ) {
    return { ledger: current.ledger, cursor: candidate.cursor };
  }
  return current;
}

/**
 * Parse a batch of raw envelopes. Unknown / future / malformed events are
 * quarantined and reported, but never stop the batch or prevent checkpoint
 * advancement.
 */
export function indexEventBatch(
  events: readonly RawEventEnvelope[],
  options: IndexEventBatchOptions = {},
): EventBatchResult {
  const accepted: AcceptedContractEvent[] = [];
  const quarantined: QuarantinedContractEvent[] = [];
  let nextCheckpoint: EventCheckpoint | null = null;

  for (const envelope of events) {
    if (!Number.isSafeInteger(envelope.ledger) || envelope.ledger < 0) {
      throw new Error('Invalid Soroban event ledger');
    }

    const checkpoint: EventCheckpoint = {
      ledger: envelope.ledger,
      cursor: envelope.cursor ?? null,
    };
    nextCheckpoint = advanceCheckpoint(nextCheckpoint, checkpoint);

    try {
      const event = parseContractEvent(envelope.raw);
      accepted.push({ ledger: envelope.ledger, cursor: checkpoint.cursor, event });
    } catch (error) {
      if (error instanceof ContractEventParseError) {
        quarantined.push({
          ledger: envelope.ledger,
          cursor: checkpoint.cursor,
          reason: quarantineReason(error.code),
          code: error.code,
          retryable: error.retryable,
          topic: error.context.topic,
        });
        options.logger?.debug('Quarantined contract event', toSafeParseLogContext(error));
      } else {
        // Unexpected failures are quarantined too, but their message is never
        // logged — it may contain a raw provider payload.
        quarantined.push({
          ledger: envelope.ledger,
          cursor: checkpoint.cursor,
          reason: 'malformed_payload',
          code: EventParseErrorCode.MALFORMED_PAYLOAD,
          retryable: false,
          topic: envelope.raw?.topic ?? 'unknown',
        });
        options.logger?.debug('Quarantined contract event', {
          code: EventParseErrorCode.MALFORMED_PAYLOAD,
          retryable: false,
        });
      }
    }
  }

  return { accepted, quarantined, nextCheckpoint };
}
