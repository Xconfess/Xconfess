import {
  registerDecorator,
  ValidationOptions,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { decodeCursor } from './cursor.util';
import { MAX_CURSOR_LENGTH } from './signed-cursor';

/**
 * Validates that a cursor string is a properly encoded base64-JSON object
 * with an ID and a recognized position field. Reject malformed cursors with
 * a clear 400 rather than silently restarting pagination from the first page.
 */
@ValidatorConstraint({ name: 'IsValidCursor', async: false })
export class IsValidCursorConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === undefined || value === null || value === '') return true; // optional field
    // Refuse oversized values before decoding them (#2553, #2714).
    if (typeof value !== 'string' || value.length > MAX_CURSOR_LENGTH)
      return false;
    const decoded = decodeCursor(value);
    if (
      decoded === undefined ||
      !('id' in decoded) ||
      (typeof decoded.id !== 'string' && typeof decoded.id !== 'number')
    ) {
      return false;
    }

    if (Number.isInteger(decoded.offset) && decoded.offset >= 0) return true;

    return ['created_at', 'createdAt', 'lastMessageAt'].some((key) => {
      const position = decoded[key];
      return typeof position === 'string' && Number.isFinite(Date.parse(position));
    });
  }

  defaultMessage(): string {
    return 'cursor must be a valid opaque pagination token.';
  }
}

export function IsValidCursor(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      target: object.constructor,
      propertyName,
      options: validationOptions,
      constraints: [],
      validator: IsValidCursorConstraint,
    });
  };
}
