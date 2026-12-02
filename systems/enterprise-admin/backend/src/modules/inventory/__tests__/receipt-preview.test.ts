import { saleExpiryCutoff } from '../../../lib/batch-expiry';
import { describe, expect, it } from 'vitest';
import { availableStockUnits, previewReceipt } from '../domain/receipt-preview';

const location = { tenantId: 'synthetic-t', storeId: 'shop', locationId: 'bin1', productId: 'p', lotId: 'lot' };
const source = { deliveryId: 'delivery1', lineId: 'line', approvedRevisionId: 'revision1', lineRevisionId: 'revision1', costLayerId: 'layer1' };
const split = { delivered: 6, acceptedReleased: 4, acceptedQuarantined: 0, awaitingInspection: 1, rejected: 1 };
const balance = { physical: 9, reserved: 2, disposition: 'RELEASED', lotStatus: 'RELEASED',
  expiryDate: new Date('2030-01-02T00:00:00+08:00') } as const;
const now = new Date('2030-01-01T23:59:59+08:00');

describe('receipt preview', () => {
  it('preserves each accepted disposition and excludes rejected units from entries', () => {
    expect(previewReceipt(location, source, split)).toEqual({ entries: [
      { ...location, ...source, acceptance: 'ACCEPTED', disposition: 'RELEASED', quantity: 4 },
      { ...location, ...source, acceptance: 'AWAITING_INSPECTION', disposition: 'QUARANTINE', quantity: 1 },
    ], rejected: 1 });
  });
  it('keeps distinct delivery cost references and bins for the same lot', () => {
    const second = previewReceipt({ ...location, locationId: 'bin2' },
      { ...source, deliveryId: 'delivery2', costLayerId: 'layer2' },
      { delivered: 4, acceptedReleased: 0, acceptedQuarantined: 4, awaitingInspection: 0, rejected: 0 });
    expect(second.entries).toEqual([{ ...location, ...source, locationId: 'bin2', deliveryId: 'delivery2',
      costLayerId: 'layer2', acceptance: 'ACCEPTED', disposition: 'QUARANTINE', quantity: 4 }]);
  });
  it.each([0, -1, 6.5, 7, 2 ** 31, NaN])('rejects invalid or unreconciled delivery %s', delivered => {
    expect(() => previewReceipt(location, source, { ...split, delivered })).toThrow();
  });
  it('requires a location and a reviewed revision', () => {
    expect(() => previewReceipt({ ...location, locationId: '' }, source, split)).toThrow();
    expect(() => previewReceipt(location, { ...source, approvedRevisionId: ' ' }, split)).toThrow();
  });
  it('rejects a prior approval after the business revision changes', () => {
    expect(() => previewReceipt(location, { ...source, lineRevisionId: 'revision2' }, split)).toThrow('Stale');
  });
  it('tracks the two cost sources for the 8 + 2 fixture without recreating the lot', () => {
    const first = previewReceipt(location, source, { delivered: 8, acceptedReleased: 7, acceptedQuarantined: 0, awaitingInspection: 1, rejected: 0 });
    const second = previewReceipt(location, { ...source, deliveryId: 'delivery2', costLayerId: 'layer2' },
      { delivered: 2, acceptedReleased: 2, acceptedQuarantined: 0, awaitingInspection: 0, rejected: 0 });
    // Immutable fixture snapshots owned by the indexed delivery, in TWD per piece.
    const unitCosts: Record<string, string> = { layer1: '10', layer2: '12' };
    const entries = [...first.entries, ...second.entries];
    expect(entries.map(e => [e.lotId, e.deliveryId, e.disposition, e.quantity, unitCosts[e.costLayerId]])).toEqual([
      ['lot', 'delivery1', 'RELEASED', 7, '10'], ['lot', 'delivery1', 'QUARANTINE', 1, '10'],
      ['lot', 'delivery2', 'RELEASED', 2, '12'],
    ]);
  });
  it('counts free stock until Taipei midnight and handles lot-wide and local holds', () => {
    expect(availableStockUnits(balance, saleExpiryCutoff(now))).toBe(7);
    expect(availableStockUnits(balance, saleExpiryCutoff(balance.expiryDate))).toBe(0);
    expect(availableStockUnits({ ...balance, lotStatus: 'BLOCKED' }, saleExpiryCutoff(now))).toBe(0);
    expect(availableStockUnits({ ...balance, disposition: 'QUARANTINE' }, saleExpiryCutoff(now))).toBe(0);
    expect(() => availableStockUnits({ ...balance, reserved: 10 }, saleExpiryCutoff(now))).toThrow();
  });
});
