export interface BackpressureSnapshot {
  queued: number;
  dropped: number;
  replaced: number;
  peakQueued: number;
}

export class WsBackpressurePolicy {
  private readonly queue: unknown[] = [];
  private dropped = 0;
  private replaced = 0;
  private peakQueued = 0;

  constructor(private readonly maxQueued = 100) {}

  enqueue<T>(item: T, critical = false): boolean {
    if (critical) {
      const index = this.queue.findIndex(
        (queued) =>
          typeof queued === 'object' &&
          queued !== null &&
          (queued as { critical?: boolean }).critical === true,
      );
      if (index >= 0) {
        this.queue[index] = { critical: true, item };
        this.replaced += 1;
      } else {
        this.queue.push({ critical: true, item });
      }
    } else if (this.queue.length < this.maxQueued) {
      this.queue.push(item);
    } else {
      const oldestDropIndex = this.queue.findIndex(
        (queued) =>
          !(
            typeof queued === 'object' &&
            queued !== null &&
            (queued as { critical?: boolean }).critical === true
          ),
      );
      if (oldestDropIndex < 0) return false;
      this.queue.splice(oldestDropIndex, 1);
      this.queue.push(item);
      this.dropped += 1;
      return false;
    }

    this.peakQueued = Math.max(this.peakQueued, this.queue.length);
    return true;
  }

  dequeue(): unknown | undefined {
    return this.queue.shift();
  }

  snapshot(): BackpressureSnapshot {
    return {
      queued: this.queue.length,
      dropped: this.dropped,
      replaced: this.replaced,
      peakQueued: this.peakQueued,
    };
  }
}
