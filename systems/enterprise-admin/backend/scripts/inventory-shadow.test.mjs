import assert from 'node:assert/strict';
import test from 'node:test';
import { compare } from './inventory-shadow.mjs';

const opening = {
  version: 1, scope: { database: 'copy', databaseOid: '1', postmasterStarted: '123.456', tenantId: 'tenant', productId: 'product' },
  observedAt: '2026-12-01T00:00:00.000Z', productQuantity: '5',
  batches: [{ id: 'old', quantity: '5' }], movements: [], allocations: [], orderItems: [],
};
const after = {
  ...opening, productQuantity: '10', batches: [{ id: 'old', quantity: '2' }, { id: 'new', quantity: '8' }],
  movements: [
    { id: 'in', type: 'IN', quantity: '8', batchId: 'new', referenceId: 'new', issues: [] },
    { id: 'out', type: 'OUT', quantity: '3', batchId: null, referenceId: 'order', issues: [] },
  ],
  orderItems: [{ id: 'item', orderId: 'order', quantity: '3', issues: [] }],
  allocations: [{ id: 'allocation', movementId: 'out', batchId: 'old', orderId: 'order', itemId: 'item', quantity: '3', issues: [] }],
};

test('rebuilds product and lot interval from the original recorded units and distinct new IDs', () => {
  const result = compare(opening, after);
  assert.equal(result.status, 'INTERVAL_MATCH');
  assert.equal(result.openingVerified, false);
  assert.deepEqual(result.batches.map(row => row.expected), ['2', '8']);
  assert.equal(result.product.expected, '10');
  assert.deepEqual(compare(opening, after), result);
  assert.equal(compare(after, after).status, 'INTERVAL_MATCH');
});

test('preserves an opening mismatch and detects equal-and-opposite lot differences', () => {
  const unequal = { ...opening, productQuantity: '9' };
  const prior = compare(unequal, unequal);
  assert.equal(prior.status, 'DIFFERENCE');
  assert.equal(prior.openingProductMinusBatches, '4');
  assert.equal(prior.currentProductMinusBatches, '4');
  const moved = structuredClone(after);
  moved.batches[0].quantity = '3'; moved.batches[1].quantity = '7';
  const result = compare(opening, moved);
  assert.equal(result.product.difference, '0');
  assert.equal(result.status, 'DIFFERENCE');
  assert.deepEqual(result.batches.map(row => row.difference), ['1', '-1']);
});

test('changed or deleted historical evidence and missing provenance make the interval incomplete', () => {
  for (const mutate of [
    s => { s.movements[0].quantity = '9'; },
    s => { s.movements.pop(); },
    s => { s.allocations[0].batchId = 'new'; },
    s => { s.allocations = []; },
    s => { s.batches.pop(); },
  ]) {
    const current = structuredClone(after); mutate(current);
    const result = compare(after, current);
    assert.equal(result.status, 'INCOMPLETE');
    assert.equal(result.product.expected, null);
  }
  for (const mutate of [
    s => { s.movements[0].type = 'ADJUSTMENT'; },
    s => { s.movements[0].issues = ['UNKNOWN_RECEIPT_SOURCE']; },
    s => { s.allocations[0].quantity = '2'; },
    s => { s.orderItems[0].issues = ['ORDER_ITEM_ALLOCATION_QUANTITY_MISMATCH']; },
    s => { s.batches.push({ id: 'sourceless', quantity: '0' }); },
    s => { s.allocations[0].orderId = 'different'; },
  ]) {
    const current = structuredClone(after); mutate(current);
    assert.equal(compare(opening, current).status, 'INCOMPLETE');
  }
});

test('rejects mixed scopes, reversed time, invalid formats and duplicate identities', () => {
  for (const mutate of [
    s => { s.scope.tenantId = 'other'; }, s => { s.scope.productId = 'other'; },
    s => { s.scope.database = 'restored-copy'; }, s => { s.scope.postmasterStarted = 'other-instance'; }, s => { s.productQuantity = '0.5'; },
    s => { s.observedAt = '2025-01-01T00:00:00.000Z'; }, s => { s.version = 2; },
    s => { s.movements.push(s.movements[0]); },
  ]) {
    const current = structuredClone(after); mutate(current);
    assert.throws(() => compare(opening, current));
  }
});
