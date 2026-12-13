import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { tenantContext } from '../src/lib/tenant.context';
import { approveReceipt, createPurchaseLine, postDelivery } from '../src/modules/inventory/operations.service';
import { BatchAuditService } from '../src/modules/product-batches/batch-audit.service';
import { markLedgerWriter } from '../src/platform/access/ledger-cutover';
import { scopedCommandIdentity } from '../src/platform/commands/unit-of-work';
import { appendReceiptPosted } from '../src/platform/events/receipt-posted';
import { claimReceipt, indexReceipt } from '../src/platform/jobs/receipt-index';

type Tx = Prisma.TransactionClient;
type Delivery = Awaited<ReturnType<typeof postDelivery>>;

// Called only after the disposable --index-order harness verifies its cluster
// and runtime. Isolate the extra rows from that fixture's expired leases.
export async function verifyReceiptPostings(db: PrismaClient,
  observe: (tx: Tx, text: string) => Promise<void>, business: () => Promise<string>) {
  const tenantId = randomUUID();
  const scope = { tenantId, storeId: tenantId };
  await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Synthetic postings' } });
  async function member(grants: string[]) {
    const actorId = randomUUID();
    await db.user.create({ data: { id: actorId, tenantId, fullName: 'Fixture', passwordHash: 'unused',
      email: actorId + '@example.invalid' } });
    await grantFixtureRole(db, tenantId, actorId, grants);
    return { ...scope, actorId };
  }
  const writer = await member(['create:products', 'update:products', 'release:product_batches']);
  const reader = await member(['read:reports']);
  const { id: productId } = await db.product.create({ data: { tenantId, name: 'Item', sku: 'A', retailPrice: 9, costPrice: 1 } });
  const { id: stockLocationId } = await db.stockLocation.create({ data: { ...scope, code: 'A', name: 'A' } });
  const key = { ...scope, productId, stockLocationId };
  const source = { sourceRevision: 'synthetic source', batchNumber: 'CHECK', expiryDate: '2099-01-01T00:00:00Z' };
  const mixed = { delivered: 6, released: 2, quarantined: 1, pending: 2, rejected: 1 };
  const cost = '1.2345';
  const post = (portions: typeof mixed, unitCost = cost) => tenantContext.run({ ...writer, plan: 'pro' }, async () => {
    const line = await createPurchaseLine({ commandId: randomUUID(), productId, stockLocationId, orderedQuantity: portions.delivered });
    const approval = await approveReceipt({ commandId: randomUUID(), purchaseLineId: line.id,
      lineRevision: line.revision, ...source, ...portions, unitCost });
    return postDelivery({ commandId: randomUUID(), approvalId: approval.id });
  });
  async function claim(id: string) {
    const claim = await claimReceipt(reader, 300_000);
    assert(claim.status === 'CLAIMED');
    assert.equal(claim.lease.eventId, id);
    return claim.lease;
  }
  async function state(id: string, matches: boolean) {
    const [row] = await db.$queryRaw<{ state: string; fence: number; indexed: boolean }[]>`
      SELECT e.state,e.fence,i.event_id IS NOT NULL AS indexed FROM receipt_posted_events e
      LEFT JOIN receipt_posted_index i USING (tenant_id,store_id,event_id)
      WHERE e.tenant_id=${tenantId} AND e.store_id=${scope.storeId} AND e.event_id=${id}`;
    assert.deepEqual(row, { state: matches ? 'DONE' : 'RUNNING', fence: 1, indexed: matches });
  }
  async function check(id: string, expected: boolean, label: string, existing?: Awaited<ReturnType<typeof claim>>) {
    const before = await business();
    const lease = existing ?? await claim(id);
    assert.equal(await indexReceipt(reader, lease), expected, label);
    assert.equal(await indexReceipt(reader, lease), false, label);
    await state(id, expected);
    assert.equal(await business(), before, label);
  }

  const a = await post(mixed);
  const earlier = await claim(a.id);
  const b = await post({ delivered: 1, released: 1, quarantined: 0, pending: 0, rejected: 0 }, '8.7654');
  assert(a.movementId && b.movementId);
  const layers = await db.receiptCostLayer.findMany({ where: { ...key } });
  assert.equal(layers.length, 2);
  const batchId = layers[0].batchId;
  assert(layers.every(layer => layer.batchId === batchId));
  assert.equal(layers.find(row => row.movementId === a.movementId)?.unitCost.toFixed(4), cost);
  assert.equal(layers.find(row => row.movementId === b.movementId)?.unitCost.toFixed(4), '8.7654');
  await db.product.update({ where: { id: productId }, data: { costPrice: 7 } });
  await check(a.id, true, 'mixed release and pending', earlier);
  await check(b.id, true, 'same lot at another price');
  console.log('PASS mixed portions, pending in quarantine, release only, same lot repriced, historical layers unchanged');

  // Only the synthetic owner models an inconsistent restore. Keep the
  // production checks, ledger gate, immutability triggers and FKs active.
  async function movement(tx: Tx, delivery: Pick<Delivery, 'id' | 'commandId' | 'approvalId'>, referenceId = delivery.id, reason: string = source.sourceRevision) {
    await markLedgerWriter(tx);
    return tx.inventoryTransaction.create({ data: { ...key, batchId, type: 'IN', writerGeneration: 2, quantity: 5,
      sourceType: 'RECEIPT_DELIVERY', sourceId: delivery.id, referenceId, actorId: writer.actorId,
      sourceRevision: delivery.approvalId, commandId: delivery.commandId, costPriceAtReceipt: cost,
      notes: source.sourceRevision, reason } });
  }
  const rejected = await post({ delivered: 1, released: 0, quarantined: 0, pending: 0, rejected: 1 });
  assert.equal(rejected.movementId, null);
  await db.$transaction(tx => movement(tx, rejected));
  await check(rejected.id, false, 'unexpected movement on full rejection');

  const duplicate = await post(mixed);
  const lease = await claim(duplicate.id);
  let waiting!: Promise<boolean>;
  await db.$transaction(async tx => {
    const locked = await tx.$queryRaw`SELECT id FROM checkout_commands WHERE tenant_id=${tenantId}
      AND store_id=${scope.storeId} AND kind='RECEIPT_DELIVERY' AND command_id=${duplicate.commandId} FOR UPDATE`;
    assert(Array.isArray(locked) && locked.length === 1);
    waiting = indexReceipt(reader, lease);
    await observe(tx, 'c.actor_id AS');
    // The extra row claims only the event's source ID. Mismatched approval
    // and command values must not hide it from the deferred source check.
    await movement(tx, { id: duplicate.id, commandId: randomUUID(), approvalId: randomUUID() }, randomUUID());
  });
  assert.equal(await waiting, false);
  assert.equal(await indexReceipt(reader, lease), false);
  await state(duplicate.id, false);
  assert.equal(await db.inventoryTransaction.count({ where: { ...scope, sourceType: 'RECEIPT_DELIVERY', sourceId: duplicate.id } }), 2);
  console.log('PASS extra receipt on full rejection and second movement committed during command lock wait refused');

  const corrected = await post(mixed);
  await tenantContext.run({ ...writer, plan: 'pro' }, async () => {
    const actor = { userId: writer.actorId, permissions: ['update:products'] };
    const reason = 'Synthetic later lot correction';
    const expiryDate = '2098-01-01T00:00:00.000Z';
    await BatchAuditService.change(batchId, { operation: 'EXPIRY', expiryDate, reason }, actor);
    const after = await BatchAuditService.change(batchId, { operation: 'COST', costPrice: 7.1234, reason }, actor);
    assert.equal(after.batchNumber, source.batchNumber);
    assert.equal(after.expiryDate.toISOString(), expiryDate);
    assert.equal(after.costPrice.toFixed(4), '7.1234');
  });
  await check(corrected.id, true, 'historical approval after audited expiry and cost correction');

  // Reconstruct only the original, immutable delivery facts. Use a complete
  // control to ensure a refusal cannot be attributed to the reconstruction.
  const variants = ['complete', 'wrong reason', 'other operator claims same delivery', 'approval batch number', 'no entry', 'wrong quantity split', 'split row', 'offset pair', 'entry without location',
    'entry without lot', 'no layer', 'extra layer', 'layer without location', 'layer quantity', 'layer cost'] as const;
  for (const variant of variants) {
    const id = randomUUID(), commandId = randomUUID();
    await db.$transaction(async tx => {
      const line = await tx.purchaseLine.create({ data: { ...key, actorId: writer.actorId,
        orderedQuantity: 6, deliveredQuantity: 6, revision: 2 } });
      const approval = await tx.receiptApproval.create({ data: { ...scope, stockLocationId, purchaseLineId: line.id,
        lineRevision: 1, ...source, batchNumber: variant === 'approval batch number' ? 'OTHER' : source.batchNumber,
        expiryDate: new Date(source.expiryDate), ...mixed, unitCost: cost, approvedBy: writer.actorId } });
      const approvalId = approval.id, purchaseLineId = line.id;
      const { id: movementId } = await movement(tx, { id, commandId, approvalId }, id,
        variant === 'wrong reason' ? 'a different document' : source.sourceRevision);
      const base = { ...key, batchId, movementId };
      const release = { ...base, disposition: 'RELEASED' as const, delta: 2 };
      const hold = { ...base, disposition: 'QUARANTINE' as const, delta: 3 };
      const entries: Prisma.StockEntryCreateManyInput[] = [release, hold];
      if (variant === 'no entry') entries.length = 0;
      if (variant === 'wrong quantity split') { release.delta = 3; hold.delta = 2; }
      if (variant === 'split row') { hold.delta = 1; entries.push({ ...hold, delta: 2 }); }
      if (variant === 'offset pair') entries.push({ ...hold, delta: -1 }, { ...hold, delta: 1 });
      if (variant === 'entry without location') entries[1].stockLocationId = null;
      if (variant === 'entry without lot') entries[1].batchId = null;
      if (entries.length) await tx.stockEntry.createMany({ data: entries });
      const layer = { ...base, quantity: 5, unitCost: cost };
      const costs: Prisma.ReceiptCostLayerCreateManyInput[] = [layer];
      if (variant === 'no layer') costs.length = 0;
      if (variant === 'extra layer') costs.push({ ...layer });
      if (variant === 'layer without location') costs[0].stockLocationId = null;
      if (variant === 'layer quantity') costs[0].quantity = 4;
      if (variant === 'layer cost') costs[0].unitCost = '1.2346';
      if (costs.length) await tx.receiptCostLayer.createMany({ data: costs });
      await tx.receiptDelivery.create({ data: { ...scope, id, stockLocationId, approvalId, purchaseLineId, movementId } });
      const identity = scopedCommandIdentity({ scope: writer, commandId, kind: 'RECEIPT_DELIVERY',
        expectedRevision: 0, payloadVersion: 2, resultVersion: 2, payload: { approvalId } });
      await tx.checkoutCommand.create({ data: { ...identity, status: 'SUCCEEDED', completedAt: new Date(),
        result: { id, purchaseLineId, approvalId, movementId, revision: 2 } } });
      if (variant === 'other operator claims same delivery') {
        const different = scopedCommandIdentity({ scope: reader, commandId: randomUUID(), kind: 'RECEIPT_DELIVERY',
          expectedRevision: 0, payloadVersion: 2, resultVersion: 2, payload: { approvalId } });
        await tx.checkoutCommand.create({ data: { ...different, status: 'SUCCEEDED', completedAt: new Date(),
          result: { id, purchaseLineId, approvalId, movementId, revision: 2 } } });
      }
      await appendReceiptPosted(tx, writer, id, commandId);
    });
    await check(id, variant === 'complete', variant);
  }
  // An event can point at a second, real delivery with the same command
  // even though event_id is unique. Claim the genuine event first.
  const crossed = await post({ delivered: 1, released: 0, quarantined: 0, pending: 0, rejected: 1 });
  const genuine = await claim(crossed.id);
  const secondId = randomUUID();
  await db.$transaction(async tx => {
    const line = await tx.purchaseLine.create({ data: { ...key, actorId: writer.actorId,
      orderedQuantity: 1, deliveredQuantity: 1, revision: 2 } });
    const approval = await tx.receiptApproval.create({ data: { ...scope, stockLocationId, purchaseLineId: line.id,
      lineRevision: 1, ...source, expiryDate: new Date(source.expiryDate), unitCost: cost, approvedBy: writer.actorId,
      delivered: 1, released: 0, quarantined: 0, pending: 0, rejected: 1 } });
    await tx.receiptDelivery.create({ data: { ...scope, id: secondId, stockLocationId, approvalId: approval.id,
      purchaseLineId: line.id, movementId: null } });
    await appendReceiptPosted(tx, writer, secondId, crossed.commandId);
  });
  await check(crossed.id, false, 'one command with a second event', genuine);
  await check(secondId, false, 'an event with no original command');
  console.log('PASS crossed receipt events refused in both directions');
  console.log('PASS restricted report worker exact movement, disposition and cost layer matrix', variants);
}
