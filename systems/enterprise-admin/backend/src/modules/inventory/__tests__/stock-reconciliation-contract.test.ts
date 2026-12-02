import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { differenceParameter, pageParameter, reconciliationResponse } from '../stock-reconciliation.generated';

it('keeps the v1 Admin, backend and OpenAPI reconciliation contract in sync', () => {
    execFileSync(process.execPath, [resolve('../../..', 'scripts/architecture/generate-stock-reconciliation.mjs'), '--check']);
});

it('rejects repeated parameters and trailing line breaks', () => {
    for (const value of [['1', '2'], '1\n', '1000001']) expect(pageParameter.safeParse(value).success).toBe(false);
    expect(differenceParameter.safeParse(['false', 'true']).success).toBe(false);
});

it('projects the public wire fields and preserves unknown availability', () => {
    const row = { id: 'lot-product', sku: 'P1', name: 'Fixture', stockUnitLabel: null,
        stockQuantity: 1, physicalBatchQuantity: -2, difference: 3, batchCount: 1,
        releasedQuantity: 0, quarantineQuantity: -2, blockedQuantity: 0, expiredQuantity: 0,
        eligibleReleasedQuantity: 0, negativeBatchCount: 1, untracedReceiptCount: 0,
        reservedQuantity: null, availableQuantity: null, historyComplete: null };
    const payload = { success: true, data: { page: 1, limit: 50, total: 1,
        observedAt: '2026-12-02T12:30:00.000Z', expiryCutoff: '2026-12-01T16:00:00.000Z',
        data: [{ ...row, costPrice: '5', tenantId: 'private' }] } };
    expect(reconciliationResponse.parse(payload).data.data).toEqual([row]);
    expect(reconciliationResponse.safeParse({ success: true, data: { ...payload.data,
        data: [{ ...row, availableQuantity: 0 }] } }).success).toBe(false);
});
