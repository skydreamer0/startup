import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

type Request = (method: 'GET' | 'PUT' | 'POST', route: string, status: number, body?: object) =>
  Promise<{ data: Record<string, unknown>; error?: { code: string } }>;

export async function runPartialStoreDay(db: PrismaClient, shiftId: string,
  snapshot: () => Promise<Record<string, unknown[]>>, request: Request) {
  const product = await request('POST', '/inventory/products', 201, {
    sku: 'PARTIAL-DAY', name: '單店驗收商品（盒）', retailPrice: 20, costPrice: 8.25,
  });
  const productId = product.data.id;
  assert.ok(typeof productId === 'string');
  async function balances(physical: number, eligible: number, quarantine: number) {
    const result = await request('GET', '/inventory/stock-reconciliation', 200);
    const rows = result.data.data;
    assert.ok(Array.isArray(rows));
    const row = rows.find(product => product.id === productId);
    assert.ok(row);
    assert.deepEqual([row.stockQuantity, row.physicalBatchQuantity, row.eligibleReleasedQuantity,
      row.quarantineQuantity, row.blockedQuantity, row.difference], [physical, physical, eligible, quarantine, 0, 0]);
    return { physical: row.physicalBatchQuantity, eligibleReleased: row.eligibleReleasedQuantity,
      quarantine: row.quarantineQuantity };
  }

  const draftId = randomUUID();
  const lotInput = [
    { batchNumber: 'RELEASED-7', expiryDate: '2099-06-01', status: 'RELEASED', quantity: 7, ordered: 9, costPrice: 8.25 },
    { batchNumber: 'QUARANTINE-1', expiryDate: '2099-01-01', status: 'QUARANTINE', quantity: 1, ordered: 1, costPrice: 9.5 },
  ];
  const draft = { title: '合成收貨草稿', lines: lotInput.map(lot => ({
    id: randomUUID(), reviewed: true,
    fields: { productId, baseUnit: '盒', batchNumber: lot.batchNumber, expiryDate: lot.expiryDate,
      orderedQuantity: String(lot.ordered), quantity: String(lot.quantity),
      quarantineQuantity: lot.status === 'QUARANTINE' ? '1' : '0', unitCost: String(lot.costPrice), note: '' },
  })) };
  await request('PUT', '/receiving-drafts/' + draftId, 200, { expectedRevision: 0, payload: draft });
  const saved = await request('GET', '/receiving-drafts/' + draftId, 200);
  assert.equal(saved.data.revision, 1);
  assert.deepEqual(saved.data.payload, draft);
  const persisted = await db.receivingDraft.findUniqueOrThrow({ where: { id: draftId } });
  assert.deepEqual(persisted.payload, draft);
  const draftTotals = draft.lines.reduce((sum, { fields }) => ({
    ordered: sum.ordered + Number(fields.orderedQuantity),
    arrived: sum.arrived + Number(fields.quantity),
  }), { ordered: 0, arrived: 0 });
  assert.deepEqual(draftTotals, { ordered: 10, arrived: 8 });
  const afterDraft = await balances(0, 0, 0);
  assert.equal(await db.inventoryTransaction.count({ where: { productId } }), 0);

  const receipts = [];
  for (const lot of lotInput) {
    const response = await request('POST', '/product-batches', 201, { productId,
      batchNumber: lot.batchNumber, expiryDate: lot.expiryDate + 'T00:00:00.000Z', status: lot.status,
      quantity: lot.quantity, costPrice: lot.costPrice, reason: '合成單據核對完成' });
    const batchId = response.data.id;
    assert.ok(typeof batchId === 'string');
    const [batch, movements] = await Promise.all([
      db.productBatch.findUniqueOrThrow({ where: { id: batchId } }),
      db.inventoryTransaction.findMany({ where: { productId, batchId } }),
    ]);
    assert.equal(batch.status, lot.status);
    assert.equal(batch.costPrice.toString(), String(lot.costPrice));
    assert.equal(movements.length, 1);
    const [movement] = movements;
    assert.deepEqual([movement.type, movement.referenceId, movement.quantity, movement.costPriceAtReceipt?.toString()],
      ['IN', batchId, lot.quantity, String(lot.costPrice)]);
    receipts.push({ batchId, batchNumber: batch.batchNumber, status: batch.status, movementId: movement.id,
      quantity: movement.quantity, unitCostAtReceipt: movement.costPriceAtReceipt!.toString() });
  }
  const afterReceipt = await balances(8, 7, 1);

  const memberPhone = '0900000811';
  const lookup = '/pos/customer-lookup?q=' + memberPhone;
  assert.equal((await request('GET', lookup, 200)).data, null);
  const registered = await request('POST', '/pos/customers', 201, { phone: memberPhone, name: '合成會員' });
  const customerId = registered.data.id;
  assert.ok(typeof customerId === 'string');
  assert.deepEqual((await request('GET', lookup, 200)).data, registered.data);
  await request('POST', '/pos/customers', 409, { phone: memberPhone, name: '重複建檔' });

  const commandId = randomUUID();
  const cart = { commandId, shiftId, customerId, paymentMethod: 'CASH', cartItems: [{ productId, quantity: 3 }] };
  const sale = await request('POST', '/pos/checkout', 201, cart);
  const orderId = sale.data.id;
  assert.ok(typeof orderId === 'string');
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId },
    include: { items: { include: { batchAllocations: { include: { movement: true } } } }, payments: true } });
  assert.deepEqual([order.customerId, order.status, order.totalAmount.toString(), order.paymentStatus],
    [customerId, 'completed', '60', 'paid']);
  assert.deepEqual(order.payments.map(p => [p.method, p.amount.toString()]), [['CASH', '60']]);
  assert.equal(order.items.length, 1);
  const [item] = order.items;
  assert.deepEqual([item.productId, item.quantity, item.unitPrice.toString()], [productId, 3, '20']);
  assert.deepEqual(item.batchAllocations.map(a => [a.batchId, a.quantity, a.movement.type,
    a.movement.quantity, a.movement.referenceId]), [[receipts[0].batchId, 3, 'OUT', 3, orderId]]);
  const afterSale = await balances(5, 4, 1);

  const beforeRecovery = await snapshot();
  const afterPurchase = await request('GET', lookup, 200);
  assert.equal(afterPurchase.data.id, customerId);
  assert.deepEqual(afterPurchase.data.recentPurchases, [{ productId, name: '單店驗收商品（盒）',
    sku: 'PARTIAL-DAY', quantity: 3, purchasedAt: order.createdAt.toISOString() }]);
  assert.deepEqual((await request('GET', '/pos/recommendations/' + customerId, 200)).data, []);
  const recovered = await request('GET', '/pos/checkout-commands/' + commandId, 200);
  assert.equal(recovered.data.status, 'SUCCEEDED');
  assert.deepEqual(recovered.data.result, sale.data);
  assert.deepEqual(await request('POST', '/pos/checkout', 201, cart), sale);
  assert.deepEqual(await snapshot(), beforeRecovery);

  const unsupported = [{ amount: 20 }, { items: [{ orderItemId: item.id, quantity: 1 }] }, { restock: true }];
  for (const intent of unsupported) {
    const rejected = await request('POST', '/pos/orders/' + orderId + '/refund', 400,
      { reason: '只退一盒／收回實物需另行處理', ...intent });
    assert.equal(rejected.error?.code, 'VALIDATION_FAILED');
    assert.deepEqual(await snapshot(), beforeRecovery);
  }
  const afterRejection = await balances(5, 4, 1);
  return { status: 'PASS', testedVia: 'HTTP / PostgreSQL', draftId, draftRevision: saved.data.revision,
    draftTotals, productId, receipts, customerId,
    afterDraft, afterReceipt, afterSale, afterRejection, orderId, commandId, paymentId: order.payments[0].id,
    paidAmount: order.payments[0].amount.toString(), saleMovementId: item.batchAllocations[0].movementId,
    rejectedInputs: unsupported, unchangedBusinessTables: Object.keys(beforeRecovery).length,
    NOT_RUN: ['supplier purchase order', 'formal partial receipt against purchase order', 'one-box financial refund',
      'physical return into quarantine', 'final physical 6 / eligible released 4 / quarantine 2',
      'sale-time cost snapshot', 'full financial day-end reconciliation'] };
}
