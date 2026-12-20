import { TractionCacheService, MAX_STALE_MS } from './traction-cache.service';

describe('TractionCacheService', () => {
  let cache: TractionCacheService;
  beforeEach(() => { cache = new TractionCacheService(); });

  it('serves cached value until invalidated', async () => {
    const compute = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    expect(await cache.getOrCompute('s1', compute)).toBe(1);
    expect(await cache.getOrCompute('s1', compute)).toBe(1);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it.each(['corrected', 'removed', 'backfilled'] as const)(
    'recomputes after %s event', async (type) => {
      const compute = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
      await cache.getOrCompute('s1', compute);
      cache.invalidate({ type, scopeIds: ['s1'] });
      expect(await cache.getOrCompute('s1', compute)).toBe(2);
    });

  it('does not invalidate unrelated scopes', async () => {
    const compute = jest.fn().mockResolvedValue(1);
    await cache.getOrCompute('other', compute);
    cache.invalidate({ type: 'removed', scopeIds: ['s1'] });
    await cache.getOrCompute('other', compute);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('bounds staleness even without invalidation', async () => {
    const compute = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const t0 = 1_000_000;
    await cache.getOrCompute('s1', compute, t0);
    expect(await cache.getOrCompute('s1', compute, t0 + MAX_STALE_MS + 1)).toBe(2);
  });

  it('does not write back a value computed before an invalidation', async () => {
    let release!: (v: number) => void;
    const slow = new Promise<number>((r) => (release = r));
    const inflight = cache.getOrCompute('s1', () => slow);
    cache.invalidate({ type: 'corrected', scopeIds: ['s1'] });
    release(1);
    await inflight;
    const fresh = jest.fn().mockResolvedValue(2);
    expect(await cache.getOrCompute('s1', fresh)).toBe(2);
  });

  it('logs no content, only type and counts', async () => {
    const spy = jest.spyOn((cache as any).logger, 'log').mockImplementation();
    cache.invalidate({ type: 'removed', scopeIds: ['secret-scope-id'] });
    expect(spy.mock.calls[0][0]).not.toContain('secret-scope-id');
  });
});
