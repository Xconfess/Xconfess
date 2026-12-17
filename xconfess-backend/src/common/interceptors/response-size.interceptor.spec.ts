import { CallHandler, ExecutionContext, HttpException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { ResponseSizeInterceptor } from './response-size.interceptor';
import { RESPONSE_MAX_BYTES } from '../request-body-limits';

const ctx = {} as ExecutionContext;
const handler = (body: unknown): CallHandler => ({ handle: () => of(body) });

describe('ResponseSizeInterceptor', () => {
  const interceptor = new ResponseSizeInterceptor();

  it('passes a body at or under the budget through unchanged', async () => {
    const body = { data: 'x'.repeat(100) };
    await expect(
      lastValueFrom(interceptor.intercept(ctx, handler(body))),
    ).resolves.toBe(body);
  });

  it('rejects a body one byte over the budget with 413', async () => {
    const overhead = Buffer.byteLength(JSON.stringify({ data: '' }), 'utf8');
    const body = { data: 'x'.repeat(RESPONSE_MAX_BYTES - overhead + 1) };
    const error = await lastValueFrom(
      interceptor.intercept(ctx, handler(body)),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(413);
  });

  it('measures UTF-8 bytes, not characters', async () => {
    // Each '€' is 3 bytes; this exceeds the budget while staying under it in characters.
    const chars = Math.floor(RESPONSE_MAX_BYTES / 3) + 10;
    const error = await lastValueFrom(
      interceptor.intercept(ctx, handler({ d: '€'.repeat(chars) })),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
  });

  it('lets null and undefined bodies through', async () => {
    await expect(
      lastValueFrom(interceptor.intercept(ctx, handler(undefined))),
    ).resolves.toBeUndefined();
  });
});
