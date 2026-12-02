import { expect, it } from 'vitest';
import { saleExpiryCutoff } from '../../../lib/batch-expiry';
import { previewInspectedRelease, previewPhysicalReturn } from '../domain/return-preview';
import { previewReceipt } from '../domain/receipt-preview';

const scope = { tenantId: 'return-test', storeId: 'store', productId: 'A' };
const location = { ...scope, locationId: 'bin', lotId: 'verified-lot' };
const allocation = { ...scope, lotId: location.lotId, saleId: 'sale', allocationId: 'allocation', sold: 3, returned: 0 };
const arrival = { ...scope, locationId: 'bin', returnId: 'physical-return', observedLotId: location.lotId, quantity: 1 };
const inspection = { returnId: arrival.returnId, inspectionId: 'inspection', authorizedForRelease: true,
  remainingQuarantined: 1, quantity: 1 };
const lot = { ...location, status: 'RELEASED' as const, expiryDate: new Date('2031-01-01T00:00:00Z') };
const cutoff = saleExpiryCutoff(new Date('2030-01-01T00:00:00Z'));

it('reconciles the physical side of all six steps, including inspected release', () => {
  const source = { deliveryId: 'first', lineId: 'line', lineRevisionId: 'v1', approvedRevisionId: 'v1', costLayerId: 'layer1' };
  const first = previewReceipt(location, source, { delivered: 8, acceptedReleased: 7, acceptedQuarantined: 0,
    awaitingInspection: 1, rejected: 0 });
  const second = previewReceipt(location, { ...source, deliveryId: 'second', costLayerId: 'layer2' },
    { delivered: 2, acceptedReleased: 2, acceptedQuarantined: 0, awaitingInspection: 0, rejected: 0 });
  const returned = previewPhysicalReturn(allocation, arrival);
  const release = previewInspectedRelease(returned, inspection, lot, cutoff);
  const totals = { RELEASED: 0, QUARANTINE: 0 };
  const snapshot = () => [totals.RELEASED + totals.QUARANTINE, totals.RELEASED, totals.QUARANTINE];
  for (const row of first.entries) totals[row.disposition] += row.quantity;
  expect(snapshot()).toEqual([8, 7, 1]);
  totals.RELEASED -= allocation.sold; // Fixture sale of three, tied to first delivery.
  expect(snapshot()).toEqual([5, 4, 1]);
  // A monetary refund has no physical stock entry.
  totals[returned.disposition] += returned.quantity;
  expect(snapshot()).toEqual([6, 4, 2]);
  for (const row of second.entries) totals[row.disposition] += row.quantity;
  expect(snapshot()).toEqual([8, 6, 2]);
  for (const row of release) totals[row.disposition] += row.delta;
  expect(snapshot()).toEqual([8, 7, 1]);
  expect(release[0].returnId).toBe(arrival.returnId);
});

it('keeps an unknown lot unidentified and prevents its release', () => {
  const unknown = previewPhysicalReturn(allocation, { ...arrival, observedLotId: null });
  expect(unknown).toMatchObject({ lotId: null, disposition: 'QUARANTINE' });
  expect(() => previewInspectedRelease(unknown, inspection, lot, cutoff)).toThrow();
  expect(() => previewPhysicalReturn(allocation, { ...arrival, observedLotId: 'other' })).toThrow();
});

it('rejects an excess return or foreign allocation', () => {
  expect(() => previewPhysicalReturn({ ...allocation, returned: 3 }, arrival)).toThrow();
  expect(() => previewPhysicalReturn(allocation, { ...arrival, tenantId: 'other' })).toThrow();
});

it('checks scoped balance, inspection, current eligibility and remaining quarantine', () => {
  const returned = previewPhysicalReturn(allocation, arrival);
  for (const patch of [{ authorizedForRelease: false }, { returnId: 'other' }, { remainingQuarantined: 0 }, { quantity: 2 }]) {
    expect(() => previewInspectedRelease(returned, { ...inspection, ...patch }, lot, cutoff)).toThrow();
  }
  for (const patch of [{ status: 'BLOCKED' as const }, { locationId: 'other' }, { expiryDate: new Date(0) }]) {
    expect(() => previewInspectedRelease(returned, inspection, { ...lot, ...patch }, cutoff)).toThrow();
  }
});
