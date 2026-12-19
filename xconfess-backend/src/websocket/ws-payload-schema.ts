import type { Logger } from '@nestjs/common';
import type { Socket } from 'socket.io';

/**
 * Explicit payload schemas for every client-emitted Socket.IO event
 * (Issue #2532).
 *
 * Socket.IO hands handlers whatever JSON the client sent: no global pipe
 * validates it. Each inbound event therefore declares a schema here, and the
 * handler calls {@link validateWsPayload} before acting. Rules shared by all
 * events:
 *
 * - the payload is a plain JSON object, or absent for events that take none
 *   (`null`, `undefined` and `{}` all mean "no payload");
 * - unknown fields are rejected, never ignored;
 * - the serialized payload is at most {@link MAX_WS_PAYLOAD_BYTES};
 * - identifiers must match a strict format, so a payload can never build an
 *   arbitrary room name (e.g. `confession:user:42`).
 *
 * Rejections are reported the same way by every gateway via
 * {@link rejectInvalidWsPayload}; neither the reply nor the log echoes payload
 * values.
 */

/** Far above any legitimate payload, far below the 1 MB transport cap. */
export const MAX_WS_PAYLOAD_BYTES = 1024;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** User ids are numeric today; this also admits opaque ids, but no `:`. */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type WsPayloadRejectionCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'PAYLOAD_NOT_OBJECT'
  | 'UNKNOWN_FIELD'
  | 'MISSING_FIELD'
  | 'INVALID_FIELD';

interface FieldSpec {
  required: boolean;
  /** Returns the normalised value, or `undefined` when invalid. */
  parse: (value: unknown) => string | undefined;
  /** Client-facing messages; never include the offending value. */
  missingMessage: string;
  invalidMessage: string;
}

export interface WsObjectSchema {
  kind: 'object';
  fields: Record<string, FieldSpec>;
}

/** Legacy events whose payload is a bare scalar rather than an object. */
export interface WsScalarSchema {
  kind: 'scalar';
  field: FieldSpec;
}

export type WsPayloadSchema = WsObjectSchema | WsScalarSchema;

export type WsValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: WsPayloadRejectionCode; message: string };

const uuid = (name: string, required = true): FieldSpec => ({
  required,
  parse: (v) =>
    typeof v === 'string' && UUID_PATTERN.test(v) ? v.toLowerCase() : undefined,
  missingMessage: `${name} is required`,
  invalidMessage: `${name} must be a UUID`,
});

const userId = (required: boolean): FieldSpec => ({
  required,
  parse: (v) => {
    const s =
      typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
        ? String(v)
        : v;
    return typeof s === 'string' && USER_ID_PATTERN.test(s) ? s : undefined;
  },
  missingMessage: 'User ID is required',
  invalidMessage: 'User ID must be 1-64 characters of [A-Za-z0-9_-]',
});

const NO_PAYLOAD: WsObjectSchema = { kind: 'object', fields: {} };

/** Every client-emitted event, by name. */
export const WS_EVENT_SCHEMAS = {
  // Reactions gateway (/reactions)
  'subscribe:confession': {
    kind: 'object',
    fields: { confessionId: uuid('Confession ID') },
  },
  'unsubscribe:confession': {
    kind: 'object',
    fields: { confessionId: uuid('Confession ID') },
  },
  // Notification gateway (/notifications)
  'subscribe:user-notifications': {
    kind: 'object',
    fields: { userId: userId(false) },
  },
  'join-notifications': { kind: 'scalar', field: userId(false) },
  'unsubscribe:user-notifications': NO_PAYLOAD,
  'mark-read': {
    kind: 'object',
    fields: { notificationId: uuid('Notification ID') },
  },
  'mark-all-read': NO_PAYLOAD,
  'get-unread-count': NO_PAYLOAD,
  // Admin gateway (/admin)
  'subscribe:admin-events': NO_PAYLOAD,
  'unsubscribe:admin-events': NO_PAYLOAD,
} satisfies Record<string, WsPayloadSchema>;

export type WsClientEvent = keyof typeof WS_EVENT_SCHEMAS;

function serializedSize(payload: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8');
  } catch {
    // Cyclic or otherwise unserialisable: cannot have come off the wire.
    return Number.POSITIVE_INFINITY;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail<T>(
  code: WsPayloadRejectionCode,
  message: string,
): WsValidationResult<T> {
  return { ok: false, code, message };
}

/**
 * Validate a client payload against its event schema.
 *
 * Object schemas yield the validated fields (absent optional fields omitted);
 * scalar schemas yield `{ value }`.
 */
export function validateWsPayload(
  event: WsClientEvent,
  payload: unknown,
): WsValidationResult<Record<string, string>> {
  const schema: WsPayloadSchema = WS_EVENT_SCHEMAS[event];

  if (serializedSize(payload) > MAX_WS_PAYLOAD_BYTES) {
    return fail('PAYLOAD_TOO_LARGE', 'Payload is too large');
  }

  if (schema.kind === 'scalar') {
    if (payload === undefined || payload === null) {
      return schema.field.required
        ? fail('MISSING_FIELD', schema.field.missingMessage)
        : { ok: true, value: {} };
    }
    const parsed = schema.field.parse(payload);
    return parsed === undefined
      ? fail('INVALID_FIELD', schema.field.invalidMessage)
      : { ok: true, value: { value: parsed } };
  }

  const body = payload ?? {};
  if (!isPlainObject(body)) {
    return fail('PAYLOAD_NOT_OBJECT', 'Payload must be a JSON object');
  }

  for (const key of Object.keys(body)) {
    if (!Object.prototype.hasOwnProperty.call(schema.fields, key)) {
      return fail('UNKNOWN_FIELD', 'Payload contains unknown fields');
    }
  }

  const value: Record<string, string> = {};
  for (const [name, spec] of Object.entries(schema.fields)) {
    const raw = body[name];
    if (raw === undefined || raw === null || raw === '') {
      if (spec.required) return fail('MISSING_FIELD', spec.missingMessage);
      continue;
    }
    const parsed = spec.parse(raw);
    if (parsed === undefined) return fail('INVALID_FIELD', spec.invalidMessage);
    value[name] = parsed;
  }
  return { ok: true, value };
}

/**
 * Report a rejected payload: one `error` event to the client and one
 * structured warning. Only the event name, socket id and rejection code are
 * logged, never payload values.
 */
export function rejectInvalidWsPayload(
  client: Pick<Socket, 'id' | 'emit'>,
  logger: Pick<Logger, 'warn'>,
  event: WsClientEvent,
  result: { code: WsPayloadRejectionCode; message: string },
): void {
  logger.warn({
    event: 'ws_payload_rejected',
    wsEvent: event,
    socketId: client.id,
    code: result.code,
  });
  client.emit('error', {
    message: result.message,
    code: 'INVALID_PAYLOAD',
    reason: result.code,
    event,
  });
}
