import {
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { ErrorCode } from '../errors/error-codes';
import { RESPONSE_MAX_BYTES } from '../request-body-limits';

/**
 * Rejects a handler result whose JSON encoding exceeds RESPONSE_MAX_BYTES.
 *
 * Applied to message and confession controllers so one response cannot grow
 * without bound. The encoded size is measured once here; Nest then encodes the
 * body again when it is sent, which is the cost of checking after the fact.
 */
@Injectable()
export class ResponseSizeInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      map((body) => {
        if (body === undefined || body === null) return body;
        const size = Buffer.byteLength(JSON.stringify(body), 'utf8');
        if (size > RESPONSE_MAX_BYTES) {
          throw new HttpException(
            {
              statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
              code: ErrorCode.REQUEST_TOO_LARGE,
              message: 'Response body exceeds the allowed size',
            },
            HttpStatus.PAYLOAD_TOO_LARGE,
          );
        }
        return body;
      }),
    );
  }
}
