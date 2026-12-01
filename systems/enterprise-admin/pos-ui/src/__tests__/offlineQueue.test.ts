import { afterEach, expect, it, vi } from 'vitest';
import { hasLegacyPendingCheckout } from '../services/offlineQueue';

afterEach(() => vi.unstubAllGlobals());

function openFixture(records: unknown[]) {
  let index = 0;
  let continued = false;
  const cursor = { onsuccess: () => {}, result: null as null | { value: unknown; continue(): void } };
  const advance = () => queueMicrotask(() => {
    const next = index++;
    continued = false;
    cursor.result = next >= records.length ? null : { value: records[next], continue() { continued = true; advance(); } };
    cursor.onsuccess();
    if (!continued) transaction.oncomplete();
  });
  const store = { openCursor: () => { advance(); return cursor; } };
  const transaction = { oncomplete: () => {}, onabort: () => {}, objectStore: vi.fn(() => store) };
  const database = { close: vi.fn(), transaction: vi.fn(() => transaction) };
  const request = { onsuccess: () => {}, result: database };
  const open = vi.fn(() => { queueMicrotask(() => request.onsuccess()); return request; });
  vi.stubGlobal('indexedDB', { open });
  return { database, open, transaction };
}

it.each([
  { rows: [], review: false },
  { rows: [{ synced: true }], review: false },
  { rows: [{ synced: true }, { synced: false, localId: 4 }], review: true },
  { rows: [{ payload: { cartItems: [] } }], review: true },
  { rows: [null], review: true },
])('only returns a review signal for legacy records $rows', async ({ rows, review }) => {
  const before = structuredClone(rows);
  const { database, open, transaction } = openFixture(rows);
  await expect(hasLegacyPendingCheckout()).resolves.toBe(review);
  expect(open).toHaveBeenCalledWith('pos-offline', 1);
  expect(database.transaction).toHaveBeenCalledExactlyOnceWith('pending_transactions', 'readonly');
  expect(transaction.objectStore).toHaveBeenCalledExactlyOnceWith('pending_transactions');
  expect(rows).toEqual(before);
  expect(database.close).toHaveBeenCalledOnce();
});

it('aborts creation on a fresh terminal', async () => {
  const request = {
    onupgradeneeded: vi.fn<(event: { oldVersion: number }) => void>(),
    onerror: () => {},
    transaction: { abort: vi.fn() },
    error: new DOMException('aborted', 'AbortError'),
  };
  vi.stubGlobal('indexedDB', { open: () => request });
  const result = hasLegacyPendingCheckout();
  request.onupgradeneeded({ oldVersion: 0 });
  request.onerror();
  await expect(result).resolves.toBe(false);
  expect(request.transaction.abort).toHaveBeenCalledOnce();
});

it('reports a read failure when a newer database cannot be opened', async () => {
  const request = { error: new DOMException('newer schema', 'VersionError'), onerror: () => {} };
  vi.stubGlobal('indexedDB', { open: () => request });
  const result = hasLegacyPendingCheckout();
  request.onerror();
  await expect(result).rejects.toBe(request.error);
});
