import { beforeEach, expect, it, vi } from 'vitest';
import { getStockReconciliation } from '../api/stock-reconciliation';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get } }));
const row = {
  id: 'sku-1', sku: '003', name: '合成核對品', stockUnitLabel: null, stockQuantity: 9, physicalBatchQuantity: 4,
  difference: 5, batchCount: 2, releasedQuantity: 2, quarantineQuantity: 1, blockedQuantity: 1,
  expiredQuantity: 1, eligibleReleasedQuantity: 1, negativeBatchCount: 0, untracedReceiptCount: 1,
  reservedQuantity: null, availableQuantity: null, historyComplete: null,
};
const page = {
  total: 51, page: 2, limit: 50, observedAt: '2026-12-01T15:59:59.999Z',
  expiryCutoff: '2026-12-01T16:00:00.000Z', data: [row],
};
const response = { success: true, data: page };
beforeEach(() => { get.mockReset(); });

it.each([true, false])('uses the requested page and discrepancy filter %s without projecting cost or filling missing values', async filter => {
  const signal = new AbortController().signal;
  get.mockResolvedValueOnce({ status: 200, data: { success: true, data: { ...page,
    data: [{ ...row, costPrice: '5.5', tenantId: 'private' }],
  } } });
  await expect(getStockReconciliation(2, signal, filter)).resolves.toEqual(page);
  expect(get).toHaveBeenCalledExactlyOnceWith('/inventory/stock-reconciliation', {
    params: { page: 2, differenceOnly: filter || undefined }, signal,
  });
});

it.each([202, 204])('does not accept a successful-looking reconciliation page on HTTP %i', async status => {
  get.mockResolvedValueOnce({ status, data: response });
  await expect(getStockReconciliation(2)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
});

it.each([
  { ...response, version: 99 }, { ...response, schemaVersion: 2 }, { ...response, payloadVersion: '1' },
  { ...response, data: { ...page, resultVersion: 99 } },
  { ...response, error: { code: 'NOT_FOUND' } }, { ...response, data: { ...page, page: 1 } },
  { ...response, data: { ...page, data: [{ ...row, availableQuantity: 0 }] } },
])('rejects mixed, mispaged or falsely complete reconciliation data %#', async invalid => {
  get.mockResolvedValueOnce({ status: 200, data: invalid });
  await expect(getStockReconciliation(2)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
});
