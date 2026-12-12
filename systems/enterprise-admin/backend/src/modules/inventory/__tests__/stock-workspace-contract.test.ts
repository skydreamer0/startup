import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { workspaceFilter, workspaceResponse } from '../stock-workspace.generated';

const productId = randomUUID(), orderId = randomUUID();
const scope = { tenantId: 'tenant', storeId: 'tenant', actorId: 'worker' };
const policy = { canSeeCost: false, canSeeOrders: false, canApprove: false, canReceive: false,
  canInspectRelease: false, canRelease: false, canDisposeReturn: false };
const hasMore = { balances: false, costLayers: false, movements: false, purchaseLines: false, returns: false, allocations: false };
const balance = { id: 'b', tenantId: scope.tenantId, storeId: scope.storeId, productId, batchId: 'lot', batchNumber: 'N',
  stockLocationId: 'bin', disposition: 'RELEASED', lotStatus: 'QUARANTINE', expiryDate: '2098-12-31T16:00:00.000Z',
  expiryDay: '2099-01-01', quantity: 2147483647, reserved: 0 };
const line = { id: 'p', productId, stockLocationId: 'bin', orderedQuantity: 1, deliveredQuantity: 1, revision: 2 };
const approval = { id: 'a', purchaseLineId: 'p', batchNumber: 'N', delivered: 1, posted: true, unitCost: null };
const delivered = { id: 'd', purchaseLineId: 'p', approvalId: 'a', movementId: 'm' };
const entry = { id: 'e', movementId: 'm', batchId: 'lot', stockLocationId: 'bin', disposition: 'RELEASED', delta: 1 };
const movement = { id: 'm', productId, type: 'IN', sourceType: 'RECEIPT_DELIVERY', sourceId: 'd', quantity: 1, entries: [entry] };
const data = { schemaVersion: 2, observedAt: '2026-12-01T01:02:03.000Z', filter: { productId, orderId: null }, scope, policy, hasMore,
  locations: [{ id: 'bin', name: 'test', code: 'A' }], approvals: [approval], purchaseLines: [line], deliveries: [delivered],
  balances: [balance], allocations: [], returns: [], costLayers: [], movements: [movement] };
const ok = (diff: object) => workspaceResponse.safeParse({ success: true, data: { ...data, ...diff } }).success;

it('keeps the standalone backend, OpenAPI and shared reader synchronized and the original reader unchanged', () => {
  execFileSync(process.execPath, [resolve('../../..', 'scripts/architecture/generate-stock-workspace.mjs'), '--check']);
  expect(createHash('sha256').update(readFileSync('../packages/contracts/test/fixtures/stock-workspace-535e64b.ts')).digest('hex'))
    .toBe('21d6dca924a4fbaeb48c6deefef5ba917f97ea1a19bae088a1e0156a93b4b537');
});
it('accepts only optional singleton UUID filters and canonicalizes uppercase IDs', () => {
  expect(workspaceFilter.parse({})).toEqual({});
  expect(workspaceFilter.parse({ productId: productId.toUpperCase(), orderId })).toEqual({ productId, orderId });
  for (const filter of [{ tenantId: productId }, { storeId: productId }, { productId: [productId, productId] },
    { orderId: [orderId] }, { productId: productId + '\n' }, { productId: '' }, { orderId: 'wrong' }])
    expect(workspaceFilter.safeParse(filter).success).toBe(false);
});
it('projects only the declared fields all the way through related rows', () => {
  const extra = { patientName: 'private', reason: 'private', credential: 'private', costPrice: '1.2000',
    commandId: 'private', passwordHash: 'private', newField: 'private', referenceId: 'private', approvedBy: 'private' };
  const payload = { success: true, ...extra, data: { ...data, ...extra, scope: { ...scope, ...extra },
    locations: [{ ...data.locations[0], ...extra }], approvals: [{ ...approval, ...extra }], deliveries: [{ ...delivered, ...extra }],
    purchaseLines: [{ ...line, ...extra }], balances: [{ ...balance, ...extra }],
    movements: [{ ...movement, ...extra, entries: [{ ...entry, ...extra }] }] } };
  expect(workspaceResponse.parse(payload)).toEqual({ success: true, data });
});
it('rejects forbidden cost and order disclosures even if a caller provides an apparently valid shape', () => {
  expect(ok({ approvals: [{ ...approval, unitCost: '1.0000' }] })).toBe(false);
  expect(ok({ costLayers: [{ id: 'e', productId, batchId: 'b', stockLocationId: null, movementId: 'm', quantity: 1, unitCost: '0.1000' }] })).toBe(false);
  expect(ok({ movements: [{ ...movement, sourceType: 'SALE', sourceId: orderId }] })).toBe(false);
  expect(ok({ filter: { productId, orderId } })).toBe(false);
  expect(ok({ allocations: [{ id: 's', orderId, productId, batchId: 'b', batchNumber: null, quantity: 1, returnedQuantity: 0 }] })).toBe(false);
  expect(ok({ approvals: [{ ...approval, sourceRevision: 'unsanitized free text' }] })).toBe(false);
  for (const unitCost of ['0.1000', '0.2000', '99999999.9999', '0.30000', 0.1 + 0.2, null, '1.0000\n']) {
    expect(ok({ policy: { ...policy, canSeeCost: true }, approvals: [{ ...approval, unitCost }] }))
      .toBe(['0.1000', '0.2000', '99999999.9999'].includes(String(unitCost)));
  }
});
it('rejects wrong observation, version, scope, quantities, states, missing children and invalid dates', () => {
  expect(ok({})).toBe(true);
  for (const patch of [{ schemaVersion: 3 }, { observedAt: '2026-02-30T00:00:00.000Z' }, { observedAt: null },
    { purchaseLines: [] }, { deliveries: [] }, { deliveries: [delivered, delivered] }, { movements: [{ ...movement, entries: [{ ...entry, movementId: 'other' }] }] },
    { approvals: [{ ...approval, posted: false }] }, { hasMore: { ...hasMore, balances: true } }, { balances: [balance, balance] }])
    expect(ok(patch)).toBe(false);
  for (const patch of [{ productId: randomUUID() }, { tenantId: 'foreign' }, { storeId: 'other' }, { reserved: -1 },
    { quantity: 2147483648 }, { quantity: 0, reserved: 1 }, { quantity: 0.1 + 0.2 }, { lotStatus: 'UNKNOWN' },
    { expiryDay: '2099-02-29' }, { expiryDate: null }, { expiryDate: '2026-12' }, { expiryDate: '2025-02-29T16:00:00.000Z' }])
    expect(ok({ balances: [{ ...balance, ...patch }] })).toBe(false);
});
it('distinguishes exact windows from overflow and rejects a leaked sentinel', () => {
  const balances = Array.from({ length: 200 }, (_, i) => ({ ...balance, id: 'balance' + i }));
  const purchaseLines = Array.from({ length: 99 }, (_, i) => ({ ...line, id: 'line' + i })).concat([line]);
  expect(ok({ balances, purchaseLines })).toBe(true);
  expect(ok({ balances, purchaseLines, hasMore: { ...hasMore, balances: true, purchaseLines: true } })).toBe(true);
  expect(ok({ balances: [...balances, balance] })).toBe(false);
  expect(ok({ purchaseLines: [...purchaseLines, { ...line, id: 'extra' }] })).toBe(false);
});
it.each([
  ['2028-02-29T15:59:59.999Z', '2028-02-29', true],
  ['2028-02-29T16:00:00.000Z', '2028-03-01', true],
  ['2028-02-29T16:00:00.000Z', '2028-02-29', false],
  ['2028-02-29T16:00:00.000Z', '2028-03-02', false],
  ['1979-07-01T15:00:00.000Z', '1979-07-02', true],
  ['1979-07-01T15:00:00.000Z', '1979-07-01', false],
] as const)('binds %s to the actual Asia/Taipei day %s', (expiryDate, expiryDay, valid) => {
  expect(ok({ balances: [{ ...balance, expiryDate, expiryDay }] })).toBe(valid);
});
it('allows unknown lot information only with both expiry fields absent as null', () => {
  const unknown = { ...balance, batchId: null, batchNumber: null, lotStatus: null, expiryDate: null, expiryDay: null };
  expect(ok({ balances: [unknown] })).toBe(true);
  expect(ok({ balances: [{ ...unknown, expiryDay: '2028-03-01' }] })).toBe(false);
  expect(ok({ balances: [{ ...unknown, expiryDate: balance.expiryDate }] })).toBe(false);
});
