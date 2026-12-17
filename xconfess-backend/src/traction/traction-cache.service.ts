import { Injectable, Logger } from '@nestjs/common';

export type SourceChangeType = 'corrected' | 'removed' | 'backfilled';

export interface SourceEventChange {
  type: SourceChangeType;
  scopeIds: string[];      // opaque ids/time buckets of affected aggregates, NOT event content
}

interface Entry<T> { value: T; computedAt: number; version: number }

export const MAX_STALE_MS = Number(process.env.TRACTION_MAX_STALE_MS ?? 5 * 60_000);

@Injectable()
export class TractionCacheService {
  private readonly logger = new Logger(TractionCacheService.name);
  private readonly store = new Map<string, Entry<unknown>>();   // swap for Redis if you use it
  private readonly versions = new Map<string, number>();

  private versionOf(scopeId: string): number {
    return this.versions.get(scopeId) ?? 0;
  }

  private key(scopeId: string) {
    return `traction:${scopeId}`;
  }

  async getOrCompute<T>(scopeId: string, compute: () => Promise<T>, now = Date.now()): Promise<T> {
    const version = this.versionOf(scopeId);
    const hit = this.store.get(this.key(scopeId)) as Entry<T> | undefined;
    if (hit && hit.version === version && now - hit.computedAt <= MAX_STALE_MS) {
      return hit.value;
    }
    const value = await compute();
    // Only store if no invalidation happened while computing
    if (this.versionOf(scopeId) === version) {
      this.store.set(this.key(scopeId), { value, computedAt: now, version });
    }
    return value;
  }

  /** Call whenever source events are corrected, removed, or backfilled. */
  invalidate(change: SourceEventChange): void {
    for (const id of new Set(change.scopeIds)) {
      this.versions.set(id, this.versionOf(id) + 1);
      this.store.delete(this.key(id));
    }
    // Diagnostics: type and count only, no ids tied to content, no payloads
    this.logger.log(`traction invalidation type=${change.type} scopes=${new Set(change.scopeIds).size}`);
  }
}
