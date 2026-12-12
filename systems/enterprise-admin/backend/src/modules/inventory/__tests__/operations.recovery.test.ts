import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { tenantContext } from '../../../lib/tenant.context';
import { getStockCommand, stockResponse } from '../operations.recovery';
import { stockKinds, type StockAction } from '../operations.contract.generated';

const db = vi.hoisted(() => ({
  transaction: vi.fn(), command: vi.fn(), approval: vi.fn(), member: vi.fn(), store: vi.fn(), user: vi.fn(),
  release: vi.fn(), policy: vi.fn(), officer: vi.fn(),
}));
vi.mock('../../../platform/access/scoped-db', () => ({ withScopedTransaction: db.transaction }));
vi.mock('../operations.service', () => ({ releasePolicyEnabled: db.release }));
vi.mock('../../store-policy/public', () => ({ activePolicy: db.policy, policyOffice: db.officer }));

const scope = { tenantId: 'tenant', storeId: 'store', actorId: 'actor' };
const grants = ['read:products', 'create:products', 'update:products', 'read:orders', 'release:product_batches'];
const commandId = randomUUID(), id = randomUUID(), purchaseLineId = randomUUID(), approvalId = randomUUID();
const returnId = randomUUID(), movementId = randomUUID(), payloadHash = 'b'.repeat(64);
const release = 'release:product_batches';
const without = (permission: string) => grants.filter(name => name !== permission);
const unknown = (action: StockAction) => ({ success: true, data: { commandId, action, status: 'UNKNOWN' } });
const read = (action: StockAction, requestPermissions = grants) =>
  tenantContext.run({ ...scope, plan: 'pro', requestPermissions }, () => getStockCommand(commandId, action));

function live(permissions: string[]) {
  const rolePermissions = permissions.map(name => {
    const [action, resource] = name.split(':');
    return { permission: { action, resource } };
  });
  db.user.mockResolvedValue({ tenant: { plan: 'pro' }, userRoles: [{ role: { rolePermissions } }] });
}
beforeEach(() => {
  vi.resetAllMocks();
  db.transaction.mockImplementation(async (_scope, fn) => fn({
    checkoutCommand: { findFirst: db.command }, receiptApproval: { findFirst: db.approval },
    storeMembership: { findFirst: db.member }, store: { findFirst: db.store }, user: { findFirst: db.user },
  }));
  db.member.mockResolvedValue({ id: 'm' });
  db.store.mockResolvedValue({ id: scope.storeId });
  live(grants);
  db.policy.mockResolvedValue({ id: 'approved' });
  db.officer.mockResolvedValue('OWNER');
  db.release.mockReturnValue(true);
  db.command.mockResolvedValue(null);
});

it.each(Object.keys(stockKinds) as StockAction[])('limits %s to one current store, actor and versioned command', async action => {
  await expect(read(action)).resolves.toEqual(unknown(action));
  expect(db.transaction).toHaveBeenCalledWith(scope, expect.any(Function), 'RepeatableRead');
  expect(db.command).toHaveBeenCalledWith({
    where: { ...scope, commandId, kind: stockKinds[action], orderId: null, status: 'SUCCEEDED', payloadVersion: 2, resultVersion: 2 },
    select: { expectedRevision: true, payloadHash: true, result: true },
  });
  expect(db.command).toHaveBeenCalledTimes(1);
});
const required: [StockAction, string][] = [
  ['purchase-lines', 'read:products'], ['purchase-lines', 'create:products'], ['deliveries', 'create:products'],
  ['receipt-approvals', 'update:products'], ['returns', 'create:products'], ['returns', 'read:orders'],
  ['return-releases', release], ['return-releases', 'update:products'],
  ['return-dispositions', 'update:products'], ['return-dispositions', 'read:orders'],
];
it.each(required)('checks %s against both current and request-level %s', async (action, permission) => {
  await expect(read(action, without(permission))).rejects.toMatchObject({ statusCode: 403 });
  live(without(permission));
  await expect(read(action)).rejects.toMatchObject({ statusCode: 403 });
  expect(db.command).not.toHaveBeenCalled();
});
it('denies revoked memberships and disabled release or disposition policies before receipt lookup', async () => {
  db.member.mockResolvedValueOnce(null);
  await expect(read('deliveries')).rejects.toMatchObject({ statusCode: 403 });
  db.release.mockReturnValue(false);
  await expect(read('return-releases')).rejects.toMatchObject({ errorCode: 'RETURN_RELEASE_POLICY_REQUIRED' });
  db.policy.mockResolvedValueOnce(null);
  await expect(read('return-dispositions')).rejects.toMatchObject({ statusCode: 403 });
  db.officer.mockResolvedValueOnce(null);
  await expect(read('return-dispositions')).rejects.toMatchObject({ statusCode: 403 });
  expect(db.command).not.toHaveBeenCalled();
});
it('uses the stored approval release count and original approver, never a client hint', async () => {
  const result = { id, purchaseLineId, lineRevision: 7 };
  db.command.mockResolvedValue({ payloadHash, expectedRevision: 7, result });
  db.approval.mockResolvedValue({ released: 2 });
  await expect(read('receipt-approvals', without(release))).rejects.toMatchObject({ statusCode: 403 });
  expect(db.approval).toHaveBeenCalledWith({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, approvedBy: scope.actorId, ...result },
    select: { released: true },
  });
  live(without(release));
  await expect(read('receipt-approvals')).rejects.toMatchObject({ statusCode: 403 });
  db.approval.mockResolvedValueOnce({ released: 0 });
  await expect(read('receipt-approvals')).resolves.toMatchObject({ data: { status: 'SUCCEEDED', expectedRevision: 7, result } });
  db.approval.mockResolvedValueOnce(null);
  await expect(read('receipt-approvals')).resolves.toEqual(unknown('receipt-approvals'));
  db.command.mockResolvedValue({ payloadHash, expectedRevision: 6, result });
  await expect(read('receipt-approvals')).resolves.toEqual(unknown('receipt-approvals'));
});
it('permits a fully rejected delivery without a movement but with the original approval', async () => {
  const result = { id, purchaseLineId, approvalId, movementId: null, revision: 4 };
  db.command.mockResolvedValue({ payloadHash, expectedRevision: 0, result });
  await expect(read('deliveries')).resolves.toEqual({ success: true, data: {
    status: 'SUCCEEDED', action: 'deliveries', resultVersion: 2, payloadVersion: 2, expectedRevision: 0, payloadHash, commandId, result,
  } });
  expect(stockResponse('deliveries', { commandId, approvalId }, { commandId, ...result }).data).toEqual({ commandId, ...result });
  for (const extra of [{ unitCost: '5.0000' }, { secret: 'private' }, { approvalId: randomUUID() }, { commandId: randomUUID() }]) {
    expect(() => stockResponse('deliveries', { commandId, approvalId }, { commandId, ...result, ...extra }))
      .toThrow(expect.objectContaining({ statusCode: 503, errorCode: 'COMMAND_UNKNOWN' }));
  }
  for (const bad of [{ result: { ...result, reason: 'private' } }, { result: null }, { payloadHash: 'wrong' }, { expectedRevision: 1 }]) {
    db.command.mockResolvedValueOnce({ payloadHash, expectedRevision: 0, result, ...bad });
    await expect(read('deliveries')).resolves.toEqual(unknown('deliveries'));
  }
});
it('validates the two legacy disposition shapes but returns neither supplier nor evidence on GET', async () => {
  const body = { commandId, returnId, quantity: 1, outcome: 'TO_SUPPLIER', supplierId: randomUUID(), evidenceRef: 'PRIVATE' };
  const result = { returnId, quantity: 1, outcome: 'TO_SUPPLIER', movementId, remaining: 0 };
  const stored = { ...result, supplierId: body.supplierId, evidenceRef: body.evidenceRef };
  for (const entry of [stored, { ...stored, id: movementId }]) {
    expect(stockResponse('return-dispositions', body, { commandId, ...entry })).toEqual({ success: true, data: { commandId, ...entry } });
    db.command.mockResolvedValue({ payloadHash, expectedRevision: 0, result: entry });
    const receipt = await read('return-dispositions');
    expect(receipt.data).toMatchObject({ status: 'SUCCEEDED' });
    expect(receipt.data.status === 'SUCCEEDED' && receipt.data.result).toEqual({ id: movementId, ...result });
    expect(JSON.stringify(receipt)).not.toMatch(/supplierId|evidenceRef|PRIVATE/);
  }
  for (const patch of [{ id }, { reason: 'private' }, { supplierId: null }]) {
    db.command.mockResolvedValue({ payloadHash, expectedRevision: 0, result: { ...stored, ...patch } });
    await expect(read('return-dispositions')).resolves.toEqual(unknown('return-dispositions'));
  }
  expect(() => stockResponse('return-dispositions', { ...body, evidenceRef: 'other' }, { commandId, ...stored }))
    .toThrow(expect.objectContaining({ errorCode: 'COMMAND_UNKNOWN' }));
});
