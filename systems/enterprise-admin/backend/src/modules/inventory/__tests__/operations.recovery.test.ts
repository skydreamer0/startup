import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { tenantContext } from '../../../lib/tenant.context';
import { scopedCommandIdentity } from '../../../platform/commands/unit-of-work';
import { getStockCommand, stockResponse } from '../operations.recovery';
import { stockKinds, type StockAction } from '../operations.contract.generated';

const db = vi.hoisted(() => ({
  transaction: vi.fn(), command: vi.fn(), approval: vi.fn(), member: vi.fn(), store: vi.fn(), user: vi.fn(),
  release: vi.fn(), policy: vi.fn(), officer: vi.fn(), posting: vi.fn(), afterSnapshot: vi.fn(), alias: vi.fn(),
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

function digest(action: StockAction, payload: Prisma.InputJsonObject, expectedRevision = 0) {
  return scopedCommandIdentity({ scope, kind: stockKinds[action], commandId,
    payloadVersion: 2, resultVersion: 2, expectedRevision, payload }).payloadHash;
}
function approvalFixture(released: number, expiryDate = '2099-02-03T00:00:00.000Z', unitCost = '10.00') {
  const result = { id, purchaseLineId, lineRevision: 7 };
  const facts = { batchNumber: 'ORIGINAL', sourceRevision: 'SYNTHETIC-1', delivered: 2,
    released, quarantined: 2 - released, pending: 0, rejected: 0 };
  const original = { ...facts, packageCount: null, packageRevisionId: null,
    unitCost: new Prisma.Decimal(unitCost), expiryDate: new Date(expiryDate) };
  const payloadHash = digest('receipt-approvals', { ...facts, purchaseLineId, lineRevision: 7, unitCost, expiryDate }, 7);
  db.command.mockResolvedValue({ payloadHash, expectedRevision: 7, result });
  db.approval.mockResolvedValue(original);
  return { result, original };
}

function live(permissions: string[]) {
  const rolePermissions = permissions.map(name => {
    const [action, resource] = name.split(':');
    return { permission: { action, resource } };
  });
  db.user.mockResolvedValue({ tenant: { plan: 'pro' }, userRoles: [{ role: { rolePermissions } }] });
}
beforeEach(() => {
  vi.resetAllMocks();
  db.transaction.mockImplementation(async (_scope, fn) => {
    const result = await fn({
      checkoutCommand: { findFirst: (args: Prisma.CheckoutCommandFindFirstArgs) =>
        typeof args.where?.commandId === 'string' ? db.command(args) : db.alias(args) },
      receiptApproval: { findFirst: db.approval }, $queryRaw: db.posting,
      storeMembership: { findFirst: db.member }, store: { findFirst: db.store }, user: { findFirst: db.user },
    });
    db.afterSnapshot();
    return result;
  });
  db.member.mockResolvedValue({ id: 'm' });
  db.store.mockResolvedValue({ id: scope.storeId });
  live(grants);
  db.policy.mockResolvedValue({ id: 'approved' });
  db.officer.mockResolvedValue('OWNER');
  db.release.mockReturnValue(true);
  db.command.mockResolvedValue(null);
  db.alias.mockResolvedValue(null);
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
  const { result } = approvalFixture(2);
  await expect(read('receipt-approvals', without(release))).rejects.toMatchObject({ statusCode: 403 });
  expect(db.approval).toHaveBeenCalledWith({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, approvedBy: scope.actorId, ...result },
    select: expect.objectContaining({ released: true, unitCost: true, expiryDate: true, sourceRevision: true }),
  });
  live(without(release));
  await expect(read('receipt-approvals')).rejects.toMatchObject({ statusCode: 403 });
  approvalFixture(0);
  await expect(read('receipt-approvals')).resolves.toMatchObject({ data: { status: 'SUCCEEDED', expectedRevision: 7, result } });
  db.approval.mockResolvedValueOnce(null);
  await expect(read('receipt-approvals')).resolves.toEqual(unknown('receipt-approvals'));
  db.command.mockResolvedValue({ payloadHash, expectedRevision: 6, result });
  await expect(read('receipt-approvals')).resolves.toEqual(unknown('receipt-approvals'));
});
it.each([
  ['2099-02-03T10:10:00Z', '10'], ['2099-02-03T10:10:01.10Z', '10.1230'], ['2099-02-03T10:10:01.123Z', '0.0001'],
])('matches the historic %s / %s input without applying current master data', async (date, cost) => {
  const { result, original } = approvalFixture(2, date, cost);
  await expect(read('receipt-approvals')).resolves.toMatchObject({ data: { status: 'SUCCEEDED', result } });
  for (const changed of [{ batchNumber: 'OTHER' }, { unitCost: new Prisma.Decimal('99.0001') },
    { sourceRevision: 'OTHER' }, { expiryDate: new Date('2098-01-01') }, { packageRevisionId: randomUUID(), packageCount: 1 }]) {
    db.approval.mockResolvedValueOnce({ ...original, ...changed });
    await expect(read('receipt-approvals')).resolves.toEqual(unknown('receipt-approvals'));
  }
});
it('does not manufacture the original submillisecond timestamp from stored milliseconds', async () => {
  approvalFixture(0, '2099-02-03T10:10:01.123456Z');
  await expect(read('receipt-approvals')).resolves.toEqual(unknown('receipt-approvals'));
});
it('withholds an approval claimed by another key in the same store regardless of operator', async () => {
  approvalFixture(2);
  db.alias.mockResolvedValueOnce({ id: randomUUID() });
  await expect(read('receipt-approvals')).resolves.toEqual(unknown('receipt-approvals'));
  expect(db.alias).toHaveBeenCalledWith({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, kind: 'RECEIPT_APPROVAL', commandId: { not: commandId },
      status: 'SUCCEEDED', payloadVersion: 2, resultVersion: 2, result: { path: ['id'], equals: id } },
    select: { id: true },
  });
});
it('permits a fully rejected delivery without a movement but with the original approval', async () => {
  const result = { id, purchaseLineId, approvalId, movementId: null, revision: 4 };
  const payloadHash = digest('deliveries', { approvalId });
  db.posting.mockResolvedValue([{ matches: true }]);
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
  expect(db.posting).toHaveBeenCalledTimes(1);
  // The posting query returns no row for either a competing delivery key
  // or missing facts. stock-posting-native.test.ts exercises the real conflict.
  db.posting.mockResolvedValueOnce([]);
  await expect(read('deliveries')).resolves.toEqual(unknown('deliveries'));
  expect(db.alias).not.toHaveBeenCalled();
  db.command.mockResolvedValueOnce({ payloadHash: digest('deliveries', { approvalId: id }), expectedRevision: 0, result });
  await expect(read('deliveries')).resolves.toEqual(unknown('deliveries'));
  expect(db.posting).toHaveBeenCalledTimes(2);
});
it.each(['read:products', 'update:products', release, 'membership', 'store'])(
  'checks current %s again in a fresh snapshot before releasing an approval', async lost => {
    approvalFixture(2);
    db.afterSnapshot.mockImplementationOnce(() => {
      if (lost === 'membership') db.member.mockResolvedValue(null);
      else if (lost === 'store') db.store.mockResolvedValue(null);
      else live(without(lost));
    });
    await expect(read('receipt-approvals')).rejects.toMatchObject({ statusCode: 403 });
    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect(db.command).toHaveBeenCalledTimes(1);
    expect(db.approval).toHaveBeenCalledTimes(1);
    expect(db.user).toHaveBeenCalledTimes(2);
  });
it.each(['policy', 'officer', 'release'] as const)('does not reuse a revoked %s decision', async lost => {
  const result = lost === 'release' ? { id, returnId, movementId } : {
    returnId, movementId, quantity: 1, outcome: 'SCRAPPED', remaining: 0, supplierId: null, evidenceRef: 'PRIVATE',
  };
  db.command.mockResolvedValue({ payloadHash, expectedRevision: 0, result });
  db.afterSnapshot.mockImplementationOnce(() => {
    if (lost === 'release') db.release.mockReturnValue(false);
    else db[lost].mockResolvedValue(null);
  });
  await expect(read(lost === 'release' ? 'return-releases' : 'return-dispositions')).rejects.toMatchObject({ statusCode: 403 });
  expect(db.transaction).toHaveBeenCalledTimes(2);
  expect(db.command).toHaveBeenCalledTimes(1);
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
