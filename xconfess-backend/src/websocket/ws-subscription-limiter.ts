export interface SubscriptionLimitPayload {
  code: 'WS_SUBSCRIPTION_LIMIT_REACHED';
  retryAfterSeconds: number;
  message: string;
  timestamp: string;
}

export interface SubscriptionLimitSnapshot {
  activeSockets: number;
  rejected: number;
}

export class WsSubscriptionLimiter {
  private readonly states = new Map<
    string,
    { count: number; resetAt: number }
  >();
  private rejected = 0;

  constructor(
    private readonly maxRequests = 30,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  allow(socketId: string): { allowed: true } | {
    allowed: false;
    payload: SubscriptionLimitPayload;
  } {
    const now = this.now();
    let state = this.states.get(socketId);

    if (!state || now >= state.resetAt) {
      state = { count: 1, resetAt: now + this.windowMs };
      this.states.set(socketId, state);
      return { allowed: true };
    }

    if (state.count >= this.maxRequests) {
      this.rejected += 1;
      return {
        allowed: false,
        payload: {
          code: 'WS_SUBSCRIPTION_LIMIT_REACHED',
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((state.resetAt - now) / 1000),
          ),
          message: 'Subscription limit reached. Please slow down.',
          timestamp: new Date(now).toISOString(),
        },
      };
    }

    state.count += 1;
    return { allowed: true };
  }

  release(socketId: string): void {
    this.states.delete(socketId);
  }

  snapshot(): SubscriptionLimitSnapshot {
    const now = this.now();
    for (const [socketId, state] of this.states) {
      if (now >= state.resetAt) this.states.delete(socketId);
    }
    return { activeSockets: this.states.size, rejected: this.rejected };
  }
}
