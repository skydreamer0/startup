import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { tenantContext } from '../../../lib/tenant.context';
import { scopedCommandIdentity } from '../../../platform/commands/unit-of-work';
import { approveReceipt, postDelivery } from '../operations.service';

const db = vi.hoisted(() => ({
  transaction: vi.fn(), claim: vi.fn(), read: vi.fn(), complete: vi.fn(),
  approval: vi.fn(), posting: vi.fn(), append: vi.fn(), product: vi.fn(), alias: vi.fn(),
}));
vi.mock('../../../platform/access/scoped-db', () => ({ withScopedTransaction: db.transaction }));
vi.mock('../../../platform/access/capabilities', () => ({ requireCapability: vi.fn() }));
vi.mock('../../../platform/events/receipt-posted', () => ({ appendReceiptPosted: db.append }));
vi.mock('../../../lib/inventory-posting', () => ({ InventoryPostingService: { lockProduct: db.product } }));
vi.mock('../receipt-source', () => ({ checkReceiptSource: vi.fn() }));
vi.mock('../disposition-policy', () => ({ requireDispositionOffice: vi.fn() }));
vi.mock('../../catalog/public', () => ({ resolvePackagePostingSnapshot: vi.fn() }));

const scope = { tenantId: randomUUID(), storeId: randomUUID(), actorId: randomUUID() };
const purchaseLineId = randomUUID(), approvalId = randomUUID(), commandId = randomUUID();
const input = { purchaseLineId, lineRevision: 1, batchNumber: 'ORIGINAL', expiryDate: '2099-01-01T01:02:03.123456Z',
  delivered: 4, released: 1, pending: 1, quarantined: 1, rejected: 1, unitCost: '41.2000',
  sourceRevision: 'SYNTHETIC-A', packageRevisionId: randomUUID(), packageCount: 2 };
const facts = {
  batchNumber: input.batchNumber, sourceRevision: input.sourceRevision, expiryDate: new Date(input.expiryDate),
  unitCost: new Prisma.Decimal('41.2'), packageRevisionId: input.packageRevisionId, packageCount: input.packageCount,
  released: 1, pending: 1, quarantined: 1, rejected: 1, delivered: 4,
};
const approve = () => tenantContext.run({ ...scope, plan: 'pro' }, () => approveReceipt({ ...input, commandId }));
const deliver = () => tenantContext.run({ ...scope, plan: 'pro' }, () => postDelivery({ approvalId, commandId }));
const unknown = { statusCode: 503, errorCode: 'COMMAND_UNKNOWN' };

function replay(kind: string, payload: Prisma.InputJsonObject, expectedRevision: number, result: object, orderId: string | null = null) {
  const identity = scopedCommandIdentity({ scope, kind, commandId, expectedRevision, payloadVersion: 2, resultVersion: 2, payload });
  db.read.mockResolvedValue({ ...identity, result, orderId, status: 'SUCCEEDED' });
}
beforeEach(() => {
  vi.resetAllMocks();
  db.claim.mockResolvedValue({ count: 0 });
  db.alias.mockResolvedValue(null);
  db.transaction.mockImplementation(async (_scope, run) => run({
    checkoutCommand: { createMany: db.claim, updateMany: db.complete,
      findFirst: (args: Prisma.CheckoutCommandFindFirstArgs) =>
        typeof args.where?.commandId === 'string' ? db.read(args) : db.alias(args) },
    receiptApproval: { findFirst: db.approval }, $queryRaw: db.posting,
  }));
});

it('binds replay to the stored approval and to the complete original body, even beyond stored timestamp precision', async () => {
  const result = { id: approvalId, purchaseLineId, lineRevision: 1 };
  replay('RECEIPT_APPROVAL', input, 1, result);
  db.approval.mockResolvedValue(facts);
  await expect(approve()).resolves.toEqual({ ...result, commandId });
  db.alias.mockResolvedValueOnce({ id: randomUUID() });
  await expect(approve()).rejects.toMatchObject(unknown);
  expect(db.approval).toHaveBeenCalledWith(expect.objectContaining({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, approvedBy: scope.actorId, ...result },
  }));
  for (const patch of [{ unitCost: new Prisma.Decimal('41.2001') }, { sourceRevision: 'OTHER' }, { released: 2, pending: 0 },
    { batchNumber: 'OTHER' }, { packageCount: 4 }, { packageRevisionId: null }, { expiryDate: new Date('2099-02-01') }]) {
    db.approval.mockResolvedValueOnce({ ...facts, ...patch });
    await expect(approve()).rejects.toMatchObject(unknown);
  }
  db.approval.mockResolvedValueOnce(null);
  await expect(approve()).rejects.toMatchObject(unknown);
  for (const patch of [{ lineRevision: 2 }, { purchaseLineId: randomUUID() }, { unexpected: true }]) {
    replay('RECEIPT_APPROVAL', input, 1, { ...result, ...patch });
    await expect(approve()).rejects.toMatchObject(unknown);
  }
  replay('RECEIPT_APPROVAL', input, 1, result, randomUUID());
  await expect(approve()).rejects.toMatchObject(unknown);
  expect(db.product).not.toHaveBeenCalled();
  expect(db.complete).not.toHaveBeenCalled();
});

it('does not post again when the original delivery cannot be matched after the idempotency claim', async () => {
  const result = { id: randomUUID(), purchaseLineId, approvalId, movementId: randomUUID(), revision: 2 };
  replay('RECEIPT_DELIVERY', { approvalId }, 0, result);
  db.posting.mockResolvedValueOnce([{ matches: true }]).mockResolvedValueOnce([]);
  await expect(deliver()).resolves.toEqual({ ...result, commandId });
  await expect(deliver()).rejects.toMatchObject(unknown);
  replay('RECEIPT_DELIVERY', { approvalId }, 0, { ...result, approvalId: randomUUID() });
  await expect(deliver()).rejects.toMatchObject(unknown);
  replay('RECEIPT_DELIVERY', { approvalId }, 0, result, randomUUID());
  await expect(deliver()).rejects.toMatchObject(unknown);
  replay('RECEIPT_DELIVERY', { approvalId: randomUUID() }, 0, result);
  await expect(deliver()).rejects.toMatchObject({ statusCode: 409, errorCode: 'COMMAND_PAYLOAD_CONFLICT' });
  expect(db.posting).toHaveBeenCalledTimes(2);
  expect(db.approval).not.toHaveBeenCalled();
  expect(db.product).not.toHaveBeenCalled();
  expect(db.complete).not.toHaveBeenCalled();
  expect(db.append).not.toHaveBeenCalled();
});
