import { AttachmentStatus } from './entities/attachment.entity';
import {
  AttachmentReconciliationService,
  AttachmentRecord,
  DEFAULT_RECONCILE_GRACE_MS,
  ObjectStorePort,
  StoredObject,
} from './attachment-reconciliation.service';

const NOW = new Date('2026-10-01T12:00:00Z');
const OLD = new Date(NOW.getTime() - 3 * DEFAULT_RECONCILE_GRACE_MS);
const RECENT = new Date(NOW.getTime() - 60_000);

function fakeStore(objects: StoredObject[], opts: { failExists?: string[]; failRemove?: string[] } = {}) {
  const present = new Set(objects.map((o) => o.key));
  const removed: string[] = [];
  const store: ObjectStorePort = {
    async *listObjects() {
      for (const o of objects) yield o;
    },
    async exists(key) {
      if (opts.failExists?.includes(key)) throw new Error('transient');
      return present.has(key);
    },
    async remove(key) {
      if (opts.failRemove?.includes(key)) throw new Error('denied');
      removed.push(key);
      present.delete(key);
    },
  };
  return { store, removed };
}

function fakeRecords(records: AttachmentRecord[], opts: { failMark?: boolean } = {}) {
  const marked: string[][] = [];
  return {
    marked,
    port: {
      async listRecords() {
        return records;
      },
      async markFailed(ids: string[]) {
        if (opts.failMark) throw new Error('db down');
        marked.push(ids);
      },
    },
  };
}

const row = (id: string, key: string, status: AttachmentStatus, createdAt: Date): AttachmentRecord => ({
  id,
  objectKey: key,
  status,
  createdAt,
});

describe('AttachmentReconciliationService (#2545)', () => {
  it('dry-run reports missing and orphaned items and changes nothing', async () => {
    const { store, removed } = fakeStore([{ key: 'orphan.bin', lastModified: OLD }]);
    const records = fakeRecords([row('a1', 'gone.png', AttachmentStatus.COMPLETED, OLD)]);
    const report = await new AttachmentReconciliationService(store, records.port).reconcile({ now: NOW });

    expect(report).toMatchObject({ mode: 'dry-run', missingObjects: 1, orphanObjects: 1, errors: 0 });
    expect(report.applied).toEqual({ recordsMarkedFailed: 0, objectsRemoved: 0 });
    expect(records.marked).toEqual([]);
    expect(removed).toEqual([]);
  });

  it('apply marks rows with missing objects FAILED and removes orphaned objects', async () => {
    const { store, removed } = fakeStore([{ key: 'orphan.bin', lastModified: OLD }]);
    const records = fakeRecords([row('a1', 'gone.png', AttachmentStatus.COMPLETED, OLD)]);
    const report = await new AttachmentReconciliationService(store, records.port).reconcile({ apply: true, now: NOW });

    expect(report.applied).toEqual({ recordsMarkedFailed: 1, objectsRemoved: 1 });
    expect(records.marked).toEqual([['a1']]);
    expect(removed).toEqual(['orphan.bin']);
  });

  it('never flags or deletes recent uploads that may still be in flight', async () => {
    const { store, removed } = fakeStore([{ key: 'fresh.bin', lastModified: RECENT }]);
    const records = fakeRecords([
      row('u1', 'uploading.png', AttachmentStatus.UPLOADING, RECENT),
      row('c1', 'just-finished.png', AttachmentStatus.COMPLETED, RECENT),
    ]);
    const report = await new AttachmentReconciliationService(store, records.port).reconcile({ apply: true, now: NOW });

    expect(report.missingObjects).toBe(0);
    expect(report.orphanObjects).toBe(0);
    expect(report.skippedRecent).toBe(3);
    expect(removed).toEqual([]);
    expect(records.marked).toEqual([]);
  });

  it('does not treat an UPLOADING or FAILED row without an object as a missing object', async () => {
    const { store } = fakeStore([]);
    const records = fakeRecords([
      row('u1', 'uploading.png', AttachmentStatus.UPLOADING, OLD),
      row('f1', 'failed.png', AttachmentStatus.FAILED, OLD),
    ]);
    const report = await new AttachmentReconciliationService(store, records.port).reconcile({ now: NOW });
    expect(report.missingObjects).toBe(0);
  });

  it('keeps going past a failed existence check and reports it as an error', async () => {
    const { store } = fakeStore([], { failExists: ['bad.png'] });
    const records = fakeRecords([
      row('a1', 'bad.png', AttachmentStatus.COMPLETED, OLD),
      row('a2', 'gone.png', AttachmentStatus.COMPLETED, OLD),
    ]);
    const report = await new AttachmentReconciliationService(store, records.port).reconcile({ now: NOW });
    expect(report.errors).toBe(1);
    expect(report.missingObjects).toBe(1);
  });

  it('keeps removing other orphans when one delete fails', async () => {
    const { store, removed } = fakeStore(
      [
        { key: 'stuck.bin', lastModified: OLD },
        { key: 'free.bin', lastModified: OLD },
      ],
      { failRemove: ['stuck.bin'] },
    );
    const records = fakeRecords([]);
    const report = await new AttachmentReconciliationService(store, records.port).reconcile({ apply: true, now: NOW });
    expect(report.errors).toBe(1);
    expect(report.applied.objectsRemoved).toBe(1);
    expect(removed).toEqual(['free.bin']);
  });

  it('counts a failed status write and does not claim the rows were marked', async () => {
    const { store } = fakeStore([]);
    const records = fakeRecords([row('a1', 'gone.png', AttachmentStatus.COMPLETED, OLD)], { failMark: true });
    const report = await new AttachmentReconciliationService(store, records.port).reconcile({ apply: true, now: NOW });
    expect(report.errors).toBe(1);
    expect(report.applied.recordsMarkedFailed).toBe(0);
  });
});
