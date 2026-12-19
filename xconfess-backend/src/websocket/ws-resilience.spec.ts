import { WsSubscriptionLimiter } from './ws-subscription-limiter';
import { WsBackpressurePolicy } from './ws-backpressure-policy';

describe('WebSocket subscription and backpressure resilience', () => {
  it('bounds per-socket subscription churn and emits a predictable retry', () => {
    let now = 1_000;
    const limiter = new WsSubscriptionLimiter(2, 10_000, () => now);

    expect(limiter.allow('socket-1').allowed).toBe(true);
    expect(limiter.allow('socket-1').allowed).toBe(true);
    const rejected = limiter.allow('socket-1');

    expect(rejected.allowed).toBe(false);
    if (!rejected.allowed) {
      expect(rejected.payload.code).toBe('WS_SUBSCRIPTION_LIMIT_REACHED');
      expect(rejected.payload.retryAfterSeconds).toBe(10);
    }

    now += 10_000;
    expect(limiter.allow('socket-1').allowed).toBe(true);
  });

  it('bounds slow-reader buffering and keeps critical state', () => {
    const policy = new WsBackpressurePolicy(2);

    expect(policy.enqueue({ id: 'one' })).toBe(true);
    expect(policy.enqueue({ id: 'two' })).toBe(true);
    expect(policy.enqueue({ id: 'three' })).toBe(false);
    expect(policy.enqueue({ unreadCount: 7 }, true)).toBe(true);

    const snapshot = policy.snapshot();
    expect(snapshot.queued).toBeLessThanOrEqual(3);
    expect(snapshot.dropped).toBeGreaterThanOrEqual(1);

    const critical = policy.dequeue();
    expect(critical).toBeDefined();
  });
});
