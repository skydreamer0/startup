import { describe, expect, it, vi } from 'vitest';
import { InventoryPostingService } from '../lib/inventory-posting';
import type { StockTransaction } from '../lib/stock-ledger';

vi.mock('../lib/stock-scope', () => ({ applyPostingScope: async () => ({ tenantId: 't', storeId: 's' }) }));
vi.mock('../platform/access/ledger-cutover', () => ({ markLedgerWriter: async () => undefined }));
vi.mock('../lib/sale-stock', () => ({ deductSaleStock: async () => new Map([['p', { name: 'synthetic' }]]) }));
vi.mock('../lib/stock-ledger', () => ({
  checkLotProjection: vi.fn(), changeBalance: vi.fn(), lockProduct: vi.fn(), changeReservation: vi.fn(),
}));

// The reservation was valid when selected. The posting transaction must still
// validate the exact balance, location and batch after other writers finish.
function post(change: 'archive' | 'cutoff' | 'batch' | 'unknown' | 'none', reserved: boolean) {
  const tx = {
    $queryRaw: async () => {
      if (change === 'unknown') throw new Error('outcome unknown');
      return change === 'archive' ? [] : [{ id: 'bin' }];
    },
    productBatch: {
      findMany: async () => change === 'cutoff' ? [] : [{ id: 'lot', quantity: 1, expiryDate: new Date('2099-01-01') }],
      updateMany: async () => ({ count: change === 'batch' ? 0 : 1 }),
    },
    stockBalance: { findMany: async () => [{ id: 'balance', stockLocationId: 'bin', quantity: 1, reserved: 0 }] },
  } as unknown as StockTransaction;
  return InventoryPostingService.debitSale(tx, [{ productId: 'p', quantity: 1 }],
    () => new Date('2026-12-01T08:00:00.000Z'), reserved ? { batchId: 'lot', balanceId: 'balance' } : undefined);
}

describe('posting a held balance after selection', () => {
  it.each(['archive', 'cutoff', 'batch'] as const)('rejects %s with a scoped reason only on held sales', async change => {
    await expect(post(change, true)).rejects.toMatchObject({ statusCode: 409, errorCode: 'RESERVATION_INELIGIBLE' });
    await expect(post(change, false)).rejects.toMatchObject({ statusCode: 400, errorCode: 'BAD_REQUEST' });
  });
  it('leaves a failed location read ambiguous', async () => {
    await expect(post('unknown', true)).rejects.toThrow('outcome unknown');
  });
  it('still posts only the selected open balance', async () => {
    const { lines } = await post('none', true);
    expect(lines[0].entries).toEqual([{ stockLocationId: 'bin', batchId: 'lot', disposition: 'RELEASED', delta: -1 }]);
  });
});
