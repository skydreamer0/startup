import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  stockActions, stockCommandParams, stockCommandQuery, stockCommandResponse, stockFields,
  stockRequests, stockResponses, stockResults, type StockAction,
} from '../operations.contract.generated';
import * as routes from '../operations.schema';

const commandId = randomUUID(), id = randomUUID(), purchaseLineId = randomUUID(), approvalId = randomUUID();
const stockLocationId = randomUUID(), returnId = randomUUID(), movementId = randomUUID(), supplierId = randomUUID();
const approval = {
  purchaseLineId, lineRevision: 3, sourceRevision: 'rd1:' + randomUUID() + ':' + randomUUID() + ':5',
  batchNumber: 'B-1', expiryDate: '2099-12-31T00:00:00.000Z', unitCost: '0.0100',
  delivered: 4, released: 1, quarantined: 1, pending: 1, rejected: 1,
};
const receipt = { returnId, quantity: 1, outcome: 'TO_SUPPLIER', supplierId, evidenceRef: 'D-1' };
const fixtures: Record<StockAction, [object, object]> = {
  'purchase-lines': [{ productId: randomUUID(), stockLocationId, orderedQuantity: 99 }, { id, revision: 1 }],
  'receipt-approvals': [approval, { id: approvalId, purchaseLineId, lineRevision: 3 }],
  deliveries: [{ approvalId }, { id, purchaseLineId, approvalId, movementId: null, revision: 4 }],
  returns: [{ allocationId: randomUUID(), stockLocationId, observedBatchId: null, quantity: 2, reason: '隔離' }, { id, movementId }],
  'return-releases': [{ returnId, quantity: 1, reason: '已核對' }, { id, returnId, movementId }],
  'return-dispositions': [{ ...receipt, reason: '供應商收回' }, { ...receipt, movementId, remaining: 0 }],
};
const unknown = { status: 'UNKNOWN', commandId, action: 'deliveries' };
const lookup = {
  status: 'SUCCEEDED', commandId, payloadVersion: 2, resultVersion: 2,
  expectedRevision: 0, payloadHash: 'e'.repeat(64),
};
const ok = (data: object) => ({ success: true, data });

it('binds all six HTTP validators to the same schemas as the Admin forms', () => {
  expect(stockActions.map(action => stockRequests[action])).toEqual([
    routes.purchaseLine, routes.receiptApproval, routes.delivery, routes.physicalReturn, routes.returnRelease, routes.returnDisposal,
  ]);
});
it.each(stockActions)('keeps legacy %s bodies, strict result fields and command IDs separate', action => {
  const [fields, result] = fixtures[action];
  expect(stockFields[action].parse(fields)).toEqual(fields);
  const post = { commandId, ...fields };
  expect(stockRequests[action].parse({ ...post, commandId: commandId.toUpperCase() })).toEqual(post);
  expect(stockRequests[action].safeParse(fields).success).toBe(false);
  expect(stockFields[action].safeParse(post).success).toBe(false);
  expect(stockResults[action].parse(result)).toEqual(result);
  expect(stockResponses[action].parse(ok({ commandId, ...result }))).toEqual(ok({ commandId, ...result }));
  expect(stockResponses[action].safeParse(ok(result)).success).toBe(false);
  for (const extra of [{ tenantId: id }, { storeId: id }, { actorId: id }, { schemaVersion: 3 }, { internalNotes: 'private' }]) {
    expect(stockRequests[action].safeParse({ ...post, ...extra }).success).toBe(false);
    expect(stockResults[action].safeParse({ ...result, ...extra }).success).toBe(false);
    expect(stockResponses[action].safeParse(ok({ commandId, ...result, ...extra })).success).toBe(false);
  }
});
it('leaves package ownership and conversion to posting while enforcing exact money and base-unit allocation', () => {
  const body = { commandId, ...approval };
  const revision = randomUUID();
  for (const pair of [{ packageRevisionId: revision }, { packageCount: 1 }, { packageRevisionId: revision, packageCount: 2 }])
    expect(routes.receiptApproval.parse({ ...body, ...pair })).toEqual({ ...body, ...pair });
  expect(routes.receiptApproval.parse({ ...body, batchNumber: '  B-1 ', sourceRevision: '  ' + approval.sourceRevision })).toEqual(body);
  for (const bad of [{ delivered: 3 }, { delivered: 5 }, { released: -1, quarantined: 3 }, { pending: 1.5, rejected: .5 },
    { unitCost: 0.01 }, { unitCost: '1e-4' }, { unitCost: '0.0000' }, { unitCost: '1.00000' }, { unitCost: '100000000' },
    { unitCost: '1.00\n' }, { packageCount: 0 }, { lineRevision: 2147483648 }, { expiryDate: '2099-02-29T00:00:00Z' },
    { sourceRevision: ' ' }, { approvedBy: id }, { movementId }])
    expect(routes.receiptApproval.safeParse({ ...body, ...bad }).success).toBe(false);
});
it('requires the supplier only on a supplier return and accepts either disposition receipt generation', () => {
  const [fields, result] = fixtures['return-dispositions'];
  expect(routes.returnDisposal.safeParse({ commandId, ...fields, supplierId: undefined }).success).toBe(false);
  expect(routes.returnDisposal.safeParse({ commandId, ...fields, outcome: 'SCRAPPED' }).success).toBe(false);
  expect(routes.returnDisposal.safeParse({ commandId, ...fields, outcome: 'SCRAPPED', supplierId: undefined }).success).toBe(true);
  for (const addition of [{}, { id: movementId }])
    expect(stockResponses['return-dispositions'].safeParse(ok({ commandId, ...result, ...addition })).success).toBe(true);
  expect(stockResponses['return-dispositions'].safeParse(ok({ commandId, ...result, id })).success).toBe(false);
});
it('never interprets client scope, release hints, duplicate query values or unknown tasks as authority', () => {
  expect(stockCommandParams.parse({ commandId: commandId.toUpperCase() })).toEqual({ commandId });
  for (const value of [{}, { commandId: 'invalid' }, { commandId: commandId + '\n' }, { commandId, storeId: id }])
    expect(stockCommandParams.safeParse(value).success).toBe(false);
  for (const params of [{}, { action: ['deliveries', 'returns'] }, { action: 'RECEIPT_DELIVERY' }, { action: '__proto__' },
    { action: 'receipt-approvals', released: 0 }, { action: 'returns', actorId: id }, { action: 'deliveries', approvalId }])
    expect(stockCommandQuery.safeParse(params).success).toBe(false);
});
it('binds each lookup to its own receipt and rejects false success, stale versions and extra projected data', () => {
  const result = fixtures['receipt-approvals'][1];
  const data = { ...lookup, action: 'receipt-approvals', result, expectedRevision: 3 };
  expect(stockCommandResponse.parse(ok(data))).toEqual(ok(data));
  expect(stockCommandResponse.parse(ok(unknown))).toEqual(ok(unknown));
  for (const bad of [{ ...unknown, result }, { ...unknown, payloadHash: data.payloadHash }, { ...data, action: 'deliveries' },
    { ...data, expectedRevision: 0 }, { ...data, expectedRevision: 4 }, { ...data, payloadVersion: 1 }, { ...data, resultVersion: 3 },
    { ...data, payloadHash: data.payloadHash + '\n' }, { ...data, result: { ...result, unitCost: '1.0000' } },
    { ...lookup, action: 'return-dispositions', result: fixtures['return-dispositions'][1] }])
    expect(stockCommandResponse.safeParse(ok(bad)).success).toBe(false);
  expect(stockCommandResponse.safeParse({ success: false, data }).success).toBe(false);
});
