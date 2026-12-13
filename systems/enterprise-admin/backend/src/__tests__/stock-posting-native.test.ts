import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { Prisma, PrismaClient } from '@prisma/client';

const enabled = process.env.PHARMACY_STOCK_NATIVE === '1';
const prefix = '/api/v1/admin';
const operations = prefix + '/inventory/operations';
describe.skipIf(!enabled)('scoped stock posting via real HTTP and PostgreSQL', () => {
  let app: Express, db: PrismaClient, token: string, restricted: string, tenantId: string, shiftId: string, productId: string, bin: string;
  let actorId: string;
  const post = (path: string, body: object, bearer = token) => request(app).post(path)
    .set('Authorization', 'Bearer ' + bearer).send(body);
  const get = (path: string, bearer = token) => request(app).get(path).set('Authorization', 'Bearer ' + bearer);
  const command = async (route: string, body: object) => {
    const response = await post(operations + route, { commandId: randomUUID(), ...body });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data;
  };
  const snapshot = async () => {
    const res = await get(operations + '/workspace?productId=' + productId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data;
  };
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.pathname !== '/wave2_stock_test'
        || url.username !== 'stock_test' || process.env.NODE_ENV !== 'test'
        || process.env.PHARMACY_RETURN_RELEASE_POLICY !== 'TEST_ONLY_D05_V1') throw new Error('Isolated stock test fixture required');
    const { PrismaClient } = await import('@prisma/client');
    db = new PrismaClient();
    app = (await import('../app')).default;
    const slug = 'stock-test-' + randomUUID();
    const tenant = await db.tenant.create({ data: { name: slug, slug, plan: 'pro' } });
    tenantId = tenant.id;
    const user = await db.user.create({ data: { email: slug + '@example.invalid', fullName: slug, tenantId, passwordHash: 'SYNTHETIC' } });
    actorId = user.id;
    const role = await db.role.create({ data: { tenantId, name: slug } });
    const permissions = ['create:products', 'update:products', 'release:product_batches', 'read:products', 'read:orders', 'create:orders', 'manage:pos'];
    for (const name of permissions) {
      const [action, resource] = name.split(':');
      const permission = await db.permission.upsert({ where: { action_resource: { action, resource } },
        create: { action, resource }, update: {} });
      await db.rolePermission.create({ data: { roleId: role.id, permissionId: permission.id } });
    }
    await db.userRole.create({ data: { tenantId, userId: user.id, roleId: role.id } });
    const { signAccessToken } = await import('../lib/jwt');
    token = signAccessToken({ userId: user.id, email: user.email, tenantId, permissions });
    restricted = signAccessToken({ userId: user.id, email: user.email, tenantId, permissions: ['read:products'] });
    bin = (await db.stockLocation.create({ data: { tenantId, storeId: tenantId, code: 'SHELF-A', name: 'Test shelf' } })).id;
    productId = (await db.product.create({ data: { tenantId, sku: 'TEST', name: 'Synthetic item', retailPrice: 25, costPrice: 10 } })).id;
    await db.customer.create({ data: { tenantId, phone: 'WALK_IN', name: 'Synthetic shopper' } });
    shiftId = (await db.shift.create({ data: { tenantId, staffId: user.id } })).id;
  });
  it('preserves physical units and stock history on an audited legacy lot release after cutover', async () => {
    const [gate] = await db.$queryRaw<{ active: boolean }[]>`
      SELECT EXISTS (SELECT FROM inventory_writer_cutover WHERE generation = 2) AS active`;
    expect(gate.active).toBe(true);
    const product = await db.product.create({ data: { tenantId, sku: randomUUID(), name: 'Synthetic legacy receipt', retailPrice: 20, costPrice: 10 } });
    const receipt = await post(prefix + '/product-batches', { productId: product.id, batchNumber: 'LEGACY',
      expiryDate: '2099-01-01T00:00:00.000Z', quantity: 4, costPrice: 10 });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);
    const batchId = receipt.body.data.id;
    const historyBefore = await db.receiptCostLayer.findMany({ where: { tenantId, batchId } });
    const reason = 'Inspected legacy lot';
    const { InventoryPostingService } = await import('../lib/inventory-posting');
    const { markLedgerWriter } = await import('../platform/access/ledger-cutover');
    const transfer = (tx: Prisma.TransactionClient) => InventoryPostingService.changeLegacyLotDisposition(tx, {
      tenantId, storeId: tenantId, productId: product.id, batchId, stockLocationId: null,
      actorId: null, sourceType: 'LOT_STATUS_CHANGE', sourceId: batchId,
      sourceRevision: 'QUARANTINE>RELEASED', reason, commandId: null,
    }, 'QUARANTINE', 'RELEASED');
    // Moving a balance alone must not release an uninspected lot.
    await expect(db.$transaction(async tx => {
      await InventoryPostingService.lockProduct(tx, tenantId, product.id);
      await transfer(tx);
    })).rejects.toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
    // Interrupt after writing real balance deltas and their immutable source,
    // before commit. A fresh query must see the original receipt unaltered.
    await expect(db.$transaction(async tx => {
      await InventoryPostingService.lockProduct(tx, tenantId, product.id);
      // Match the real batch-audit writer order before injecting the failure.
      await markLedgerWriter(tx);
      await tx.productBatch.update({ where: { id: batchId }, data: { status: 'RELEASED' } });
      await transfer(tx);
      expect(await tx.inventoryTransaction.count({ where: { tenantId, batchId, type: 'DISPOSITION_TRANSFER' } })).toBe(1);
      throw new Error('Synthetic abort after disposition transfer');
    })).rejects.toThrow('Synthetic abort after disposition transfer');
    expect((await db.productBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe('QUARANTINE');
    expect(await db.stockBalance.findMany({ where: { tenantId, batchId } }))
      .toEqual([expect.objectContaining({ disposition: 'QUARANTINE', quantity: 4 })]);
    expect(await db.inventoryTransaction.count({ where: { tenantId, batchId, type: 'DISPOSITION_TRANSFER' } })).toBe(0);
    expect(await db.stockEntry.count({ where: { tenantId, batchId } })).toBe(1);
    const released = await post(prefix + '/product-batches/' + batchId + '/status', { status: 'RELEASED', reason });
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    const movement = await db.inventoryTransaction.findFirstOrThrow({ where: { tenantId, batchId, type: 'DISPOSITION_TRANSFER' } });
    expect(movement).toMatchObject({ quantity: 4, reason, writerGeneration: 2 });
    const entries = await db.stockEntry.findMany({ where: { tenantId, movementId: movement.id } });
    expect(entries.map(row => [row.disposition, row.delta]).sort()).toEqual([['QUARANTINE', -4], ['RELEASED', 4]]);
    expect((await db.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(4);
    expect(await db.receiptCostLayer.findMany({ where: { tenantId, batchId } })).toEqual(historyBefore);
    expect((await get(operations + '/ledger-replay/' + product.id)).body.data.matches).toBe(true);
  });
  it('replays split receipts, reconciles sale and refund, quarantines and releases only the inspected unit', async () => {
    const line = await command('/purchase-lines', { productId, stockLocationId: bin, orderedQuantity: 10 });
    const draft = { purchaseLineId: line.id, lineRevision: 1, batchNumber: 'SYNTH-LOT', expiryDate: '2099-01-01T00:00:00.000Z',
      unitCost: '10.0000', delivered: 8, released: 7, quarantined: 1, pending: 0, rejected: 0, sourceRevision: 'SYNTH-PAPER-A' };
    const approval = await command('/receipt-approvals', draft);
    const payload = { approvalId: approval.id, commandId: randomUUID() };
    const [first, replay] = await Promise.all([command('/deliveries', payload), command('/deliveries', payload)]);
    expect(first).toEqual(replay);
    const stale = await post(operations + '/deliveries', { approvalId: approval.id, commandId: randomUUID() });
    expect(stale.status).toBe(409);
    const sale = await post(prefix + '/pos/checkout', { shiftId, cartItems: [{ productId, quantity: 3 }], paymentMethod: 'CASH', commandId: randomUUID() });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    const allocation = await db.saleBatchAllocation.findFirstOrThrow({ where: { tenantId, orderId: sale.body.data.id } });
    const stockBeforeRefund = (await snapshot()).balances;
    const refund = await post(prefix + '/pos/orders/' + allocation.orderId + '/refund', { reason: 'Synthetic refund only' });
    expect(refund.status, JSON.stringify(refund.body)).toBe(200);
    expect((await snapshot()).balances).toEqual(stockBeforeRefund);
    const ret = await command('/returns', { allocationId: allocation.id, stockLocationId: bin, observedBatchId: allocation.batchId,
      quantity: 1, reason: 'Observed sealed return' });
    const second = await command('/receipt-approvals', { ...draft, lineRevision: 2, sourceRevision: 'SYNTH-PAPER-B',
      released: 2, quarantined: 0, delivered: 2, unitCost: '12.0000' });
    await command('/deliveries', { approvalId: second.id });
    const release = { commandId: randomUUID(), returnId: ret.id, quantity: 1, reason: 'Seal, lot, expiry and storage inspected' };
    expect((await post(operations + '/return-releases', release, restricted)).status).toBe(403);
    const raced = await Promise.all([post(operations + '/return-releases', release),
      post(operations + '/return-releases', { ...release, commandId: randomUUID() })]);
    expect(raced.map(r => r.status).sort()).toEqual([200, 409]);
    const end = await snapshot();
    expect(end.balances.map((b: { quantity: number }) => b.quantity).sort()).toEqual([1, 7]);
    expect(end.costLayers.map((c: { unitCost: string; quantity: number }) => [c.unitCost, c.quantity])).toEqual([['12.0000', 2], ['10.0000', 8]]);
    expect(end.purchaseLines[0].deliveredQuantity).toBe(10);
    expect(end.returns[0].releasedQuantity).toBe(1);
    expect(await db.productBatch.count({ where: { tenantId, productId } })).toBe(1);
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).stockQuantity).toBe(8);
    const rebuilt = await get(operations + '/ledger-replay/' + productId);
    expect(rebuilt.body.data).toMatchObject({ matches: true, rows: expect.arrayContaining([
      expect.objectContaining({ disposition: 'RELEASED', rebuilt: '7' }), expect.objectContaining({ disposition: 'QUARANTINE', rebuilt: '1' })]) });
    expect((await get(operations + '/ledger-replay/' + randomUUID())).status).toBe(404);
    const limited = await get(operations + '/workspace?productId=' + productId, restricted);
    expect(limited.body.data).toMatchObject({ allocations: [], returns: [], costLayers: [], policy: { canInspectRelease: false } });
  });
  it('checks historical receipts against posted rows across later deliveries, including a full rejection', async () => {
    const { applyDatabaseScope } = await import('../platform/access/database-settings');
    const { assertApprovalReceipt, assertDeliveryReceipt, verifiedApproval, verifiedDelivery } =
      await import('../modules/inventory/receipt-command-proof');
    const scope = { tenantId, storeId: tenantId, actorId };
    const product = await db.product.create({ data: {
      tenantId, sku: randomUUID(), name: 'Original command proof', retailPrice: 40, costPrice: 35,
    } });
    const line = await command('/purchase-lines', { productId: product.id, stockLocationId: bin, orderedQuantity: 7 });
    const first = {
      commandId: randomUUID(), purchaseLineId: line.id, lineRevision: 1, batchNumber: 'SPLIT-ORIGINAL',
      expiryDate: '2099-02-01T00:00:00Z', sourceRevision: 'SYNTHETIC-FIRST', unitCost: '10.1200',
      delivered: 4, released: 1, quarantined: 1, pending: 1, rejected: 1,
    };
    const approval = await command('/receipt-approvals', first);
    const accepted = { approvalId: approval.id, commandId: randomUUID() };
    const posted = await command('/deliveries', accepted);
    const last = { ...first, commandId: randomUUID(), lineRevision: 2, unitCost: '12.3456', sourceRevision: 'SYNTHETIC-LAST',
      delivered: 3, released: 0, quarantined: 0, pending: 0, rejected: 3, expiryDate: '2099-02-01T00:00:00.123456Z' };
    const second = await command('/receipt-approvals', last);
    const refused = { approvalId: second.id, commandId: randomUUID() };
    const rejected = await command('/deliveries', refused);
    expect(posted).toMatchObject({ purchaseLineId: line.id, revision: 2, movementId: expect.any(String) });
    expect(rejected).toMatchObject({ purchaseLineId: line.id, revision: 3, movementId: null });

    const state = () => db.$transaction(async tx => {
      await applyDatabaseScope(tx, scope);
      const where = { tenantId, storeId: scope.storeId, productId: product.id };
      const events = await tx.$queryRaw<{ id: string; command: string }[]>`
        SELECT event_id AS id, command_id AS command FROM receipt_posted_events
        WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND event_id IN (${posted.id},${rejected.id})
        ORDER BY event_id`;
      const keys = [first, last, accepted, refused].map(row => row.commandId);
      return {
        events,
        commands: await tx.checkoutCommand.findMany({ where: { ...scope, commandId: { in: keys } }, orderBy: { id: 'asc' } }),
        line: await tx.purchaseLine.findUniqueOrThrow({ where: { id: line.id } }),
        movements: await tx.inventoryTransaction.findMany({ where, orderBy: { id: 'asc' } }),
        entries: await tx.stockEntry.findMany({ where, orderBy: { id: 'asc' } }),
        layers: await tx.receiptCostLayer.findMany({ where, orderBy: { id: 'asc' } }),
      };
    });
    const before = await state();
    expect(before.commands).toHaveLength(4);
    expect(before.events).toHaveLength(2);
    expect(before.line).toMatchObject({ revision: 3, deliveredQuantity: 7 });
    expect(before.movements).toHaveLength(1);
    expect(before.entries).toHaveLength(2);
    expect(before.layers).toHaveLength(1);
    const lookup = async (action: string, key: string) => {
      const response = await get(operations + '/commands/' + key + '?action=' + action);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.data;
    };
    const a = await lookup('receipt-approvals', first.commandId);
    const d = await lookup('deliveries', accepted.commandId);
    expect(a).toMatchObject({ status: 'SUCCEEDED', result: { id: approval.id, lineRevision: 1 } });
    expect(d).toMatchObject({ status: 'SUCCEEDED', result: { id: posted.id, revision: 2, movementId: posted.movementId } });
    expect(await lookup('deliveries', refused.commandId)).toMatchObject({
      status: 'SUCCEEDED', result: { id: rejected.id, revision: 3, movementId: null },
    });
    expect(await lookup('receipt-approvals', last.commandId)).toEqual({
      status: 'UNKNOWN', commandId: last.commandId, action: 'receipt-approvals',
    });
    expect(await command('/receipt-approvals', first)).toEqual(approval);
    expect(await command('/receipt-approvals', last)).toEqual(second);
    expect(await command('/deliveries', accepted)).toEqual(posted);
    expect(await command('/deliveries', refused)).toEqual(rejected);
    const mismatch = await post(operations + '/deliveries', { ...accepted, approvalId: second.id });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe('COMMAND_PAYLOAD_CONFLICT');

    // Feed partially restored JSON into both production verifiers. Keep the
    // actual command, event, ledger, cost and receipt rows untouched.
    await db.$transaction(async tx => {
      await applyDatabaseScope(tx, scope);
      const proof = { commandId: accepted.commandId, payloadHash: d.payloadHash };
      const replay = assertDeliveryReceipt(accepted);
      await expect(verifiedDelivery(tx, scope, d.result, 0, proof)).resolves.toBe(true);
      for (const patch of [{ id: rejected.id }, { movementId: null }, { revision: 3 },
        { purchaseLineId: randomUUID() }, { approvalId: second.id }, { movementId: randomUUID() }]) {
        const damaged = { ...d.result, ...patch };
        await expect(verifiedDelivery(tx, scope, damaged, 0, proof)).resolves.toBe(false);
        await expect(replay(tx, scope, damaged, null)).rejects.toMatchObject({ errorCode: 'COMMAND_UNKNOWN' });
      }
      await expect(replay(tx, scope, d.result, randomUUID())).rejects.toMatchObject({ errorCode: 'COMMAND_UNKNOWN' });
      await expect(assertDeliveryReceipt({ ...refused, commandId: randomUUID() })(tx, scope, {
        id: rejected.id, approvalId: second.id, movementId: null, revision: 3, purchaseLineId: line.id,
      }, null)).rejects.toMatchObject({ errorCode: 'COMMAND_UNKNOWN' });
      const bad = { ...a.result, id: second.id };
      await expect(verifiedApproval(tx, scope, bad, 1, { commandId: first.commandId, payloadHash: a.payloadHash })).resolves.toBeNull();
      await expect(assertApprovalReceipt(first)(tx, scope, bad, null)).rejects.toMatchObject({ errorCode: 'COMMAND_UNKNOWN' });
    });
    // The owner of a second command need not be the original operator.
    // Model an inconsistent restore in a disposable transaction. Neither
    // approval nor full rejection can have two owners in one store.
    const rollback = new Error('roll back competing receipt commands');
    await expect(db.$transaction(async tx => {
      await applyDatabaseScope(tx, scope);
      const other = await tx.user.create({ data: {
        email: randomUUID() + '@example.invalid', fullName: 'Other fixture', tenantId, passwordHash: 'SYNTHETIC',
      } });
      const receipt = { id: rejected.id, approvalId: second.id, movementId: null, revision: 3, purchaseLineId: line.id };
      for (const [kind, result] of [
        ['RECEIPT_APPROVAL', { id: approval.id, purchaseLineId: line.id, lineRevision: 1 }],
        ['RECEIPT_DELIVERY', receipt],
      ] as const) {
        await tx.checkoutCommand.create({ data: {
          ...scope, actorId: other.id, kind, result, commandId: randomUUID(), expectedRevision: kind === 'RECEIPT_DELIVERY' ? 0 : 1,
          payloadHash: 'a'.repeat(64), payloadVersion: 2, resultVersion: 2, status: 'SUCCEEDED', completedAt: new Date(),
        } });
      }
      await expect(verifiedApproval(tx, scope, a.result, 1, { commandId: first.commandId,
        payloadHash: a.payloadHash })).resolves.toBeNull();
      await expect(verifiedDelivery(tx, scope, receipt, 0, refused)).resolves.toBe(false);
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await state()).toEqual(before);
  }, 15000);
});
